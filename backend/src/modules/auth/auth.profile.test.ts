import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import argon2 from "argon2";
import type { Request, Response } from "express";
import { Redis } from "ioredis";
import { env } from "../../config/env.js";
import { prisma } from "../../lib/prisma.js";
import { stub } from "../../test/fixtures.js";
import { authRouter } from "./auth.routes.js";
import { hashRefreshToken } from "./auth.tokens.js";

const staff = {
  id: 3,
  fullName: "Ama Mensah",
  email: "ama@example.com",
  setupRequired: false,
  role: "DISTRICT_ADMIN",
  regionIds: [1],
  districtIds: [2],
};

// These routes sit behind `authenticate`, so call the final (route) handler directly with the
// authenticated user already in locals.
function handlerFor(path: string, method: string) {
  const layer = authRouter.stack.find(
    (item) => item.route?.path === path && Reflect.get(Reflect.get(item.route, "methods"), method),
  );
  const handle = layer?.route?.stack.at(-1)?.handle;
  assert.ok(handle);
  return (request: object, response: object) =>
    handle(request as Request, response as Response, (error) => {
      if (error) throw error;
    });
}

function response() {
  return {
    locals: { user: staff },
    code: 200,
    body: null as unknown,
    status(code: number) {
      this.code = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
}

function request(body: unknown, cookies: Record<string, string> = {}) {
  return { body, cookies, get: () => undefined };
}

const changePassword = handlerFor("/password", "patch");
const OLD = "OldPassword9";
const NEW = "FreshPassword42";

function stubWrites(t: TestContext) {
  // invalidateStaffAuth clears the Redis auth cache; keep it in memory so the test process exits.
  stub(t, Redis.prototype, "connect", async () => undefined);
  stub(t, Redis.prototype, "del", async () => 1);
  stub(t, prisma.auditLog, "create", async (args: unknown) => args);
  const calls: Record<string, unknown> = {};
  const tx = {
    user: { update: async (args: unknown) => (calls.update = args) },
    refreshToken: { updateMany: async (args: unknown) => (calls.revoke = args) },
    userPasswordResetToken: { deleteMany: async (args: unknown) => (calls.resetTokens = args) },
  };
  const transaction = stub(t, prisma, "$transaction", async (fn: (client: unknown) => unknown) =>
    fn(tx),
  );
  return { calls, transaction };
}

test("staff can read their own profile with scope names resolved", async (t) => {
  stub(t, prisma.user, "findUnique", async (args: { where: { id: number } }) => {
    assert.deepEqual(args.where, { id: 3 });
    return { ...staff, phone: "0240000000", createdAt: new Date(0) };
  });
  stub(t, prisma.region, "findMany", async () => [{ id: 1, name: "Volta" }]);
  stub(t, prisma.district, "findMany", async () => [{ id: 2, name: "Ho" }]);
  const res = response();
  await handlerFor("/profile", "get")({}, res);
  assert.equal(res.code, 200);
  const data = (res.body as { data: { districts: unknown; regions: unknown } }).data;
  assert.deepEqual(data.districts, [{ id: 2, name: "Ho" }]);
  assert.deepEqual(data.regions, [{ id: 1, name: "Volta" }]);
});

test("staff change their password; other sessions and reset links are revoked", async (t) => {
  const passwordHash = await argon2.hash(OLD);
  stub(t, prisma.user, "findUnique", async () => ({ ...staff, passwordHash }));
  const { calls } = stubWrites(t);

  const res = response();
  await changePassword(
    request(
      { currentPassword: OLD, newPassword: NEW },
      { [env.REFRESH_COOKIE_NAME]: "current-token" },
    ),
    res,
  );

  assert.equal(res.code, 200);
  const updated = calls.update as { data: { passwordHash: string } };
  assert.ok(await argon2.verify(updated.data.passwordHash, NEW));
  assert.deepEqual((calls.revoke as { where: unknown }).where, {
    userId: 3,
    revokedAt: null,
    tokenHash: { not: hashRefreshToken("current-token") },
  });
  assert.deepEqual(calls.resetTokens, { where: { userId: 3, consumedAt: null } });
});

test("a wrong current password is rejected without signing the user out", async (t) => {
  const passwordHash = await argon2.hash(OLD);
  stub(t, prisma.user, "findUnique", async () => ({ ...staff, passwordHash }));
  const { transaction } = stubWrites(t);

  const res = response();
  await changePassword(request({ currentPassword: "WrongPassword1", newPassword: NEW }), res);

  assert.equal(res.code, 400);
  assert.equal(transaction.mock.callCount(), 0);
});

test("a new password that breaks the rules is rejected before checking the account", async (t) => {
  const lookup = stub(t, prisma.user, "findUnique", async () => assert.fail("must not query"));
  const { transaction } = stubWrites(t);

  for (const newPassword of ["short1", "nodigitshere", OLD]) {
    const res = response();
    await changePassword(request({ currentPassword: OLD, newPassword }), res);
    assert.equal(res.code, 400, newPassword);
  }
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(transaction.mock.callCount(), 0);
});

const updateProfile = handlerFor("/profile", "patch");

function stubProfileWrites(t: TestContext, existing: Record<string, unknown>) {
  stub(t, Redis.prototype, "connect", async () => undefined);
  stub(t, Redis.prototype, "del", async () => 1);
  stub(t, prisma.auditLog, "create", async (args: unknown) => args);
  stub(t, prisma.user, "findUnique", async () => existing);
  const update = stub(t, prisma.user, "update", async (args: unknown) => args);
  stub(t, prisma.user, "findUniqueOrThrow", async () => ({ ...staff, phone: "0241234567" }));
  return update;
}

test("staff update their own name immediately, without a password or approval", async (t) => {
  const passwordHash = await argon2.hash(OLD);
  const update = stubProfileWrites(t, { ...staff, phone: null, isActive: true, passwordHash });

  const res = response();
  await updateProfile(request({ fullName: "Ama K. Mensah" }), res);

  assert.equal(res.code, 200);
  assert.deepEqual(update.mock.calls[0]?.arguments[0], {
    where: { id: 3 },
    data: { fullName: "Ama K. Mensah" },
  });
});

test("role and access scope cannot be changed through the profile endpoint", async (t) => {
  const passwordHash = await argon2.hash(OLD);
  const update = stubProfileWrites(t, { ...staff, phone: null, isActive: true, passwordHash });

  const res = response();
  await updateProfile(
    request({ fullName: "Ama Mensah II", role: "SUPER_ADMIN", regionIds: [], districtIds: [] }),
    res,
  );

  assert.equal(res.code, 200);
  const saved = update.mock.calls[0]?.arguments[0] as { data: Record<string, unknown> };
  assert.deepEqual(Object.keys(saved.data), ["fullName"]);
});

test("changing the phone requires the current password", async (t) => {
  const passwordHash = await argon2.hash(OLD);
  const update = stubProfileWrites(t, { ...staff, phone: null, isActive: true, passwordHash });

  for (const currentPassword of [undefined, "WrongPassword1"]) {
    const res = response();
    await updateProfile(request({ phone: "024 123 4567", currentPassword }), res);
    assert.equal(res.code, 400);
  }
  assert.equal(update.mock.callCount(), 0);
});

test("a phone change with the right password is normalized and saved", async (t) => {
  const passwordHash = await argon2.hash(OLD);
  const update = stubProfileWrites(t, { ...staff, phone: null, isActive: true, passwordHash });

  const res = response();
  await updateProfile(request({ phone: "+233 24 123 4567", currentPassword: OLD }), res);

  assert.equal(res.code, 200);
  assert.deepEqual(update.mock.calls[0]?.arguments[0], {
    where: { id: 3 },
    data: { phone: "0241234567" },
  });
});

test("a phone-only account cannot remove its phone number", async (t) => {
  const passwordHash = await argon2.hash(OLD);
  const update = stubProfileWrites(t, {
    ...staff,
    email: null,
    phone: "0241234567",
    isActive: true,
    passwordHash,
  });

  const res = response();
  await updateProfile(request({ phone: "", currentPassword: OLD }), res);

  assert.equal(res.code, 400);
  assert.equal(update.mock.callCount(), 0);
});
