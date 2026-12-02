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
  role: "DISTRICT_ADMIN",
  regionId: 1,
  districtId: 2,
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
const STRONG = "N3w-Strong-Password!";

function stubWrites(t: TestContext) {
  // invalidateStaffAuth clears the Redis auth cache; keep it in memory so the test process exits.
  stub(t, Redis.prototype, "connect", async () => undefined);
  stub(t, Redis.prototype, "del", async () => 1);
  const update = stub(t, prisma.user, "update", (args: unknown) => args);
  const revoke = stub(t, prisma.refreshToken, "updateMany", (args: unknown) => args);
  const transaction = stub(t, prisma, "$transaction", async (operations: unknown[]) => operations);
  stub(t, prisma.auditLog, "create", async (args: unknown) => args);
  return { update, revoke, transaction };
}

test("staff can read their own profile", async (t) => {
  stub(t, prisma.user, "findUnique", async (args: { where: { id: number } }) => {
    assert.deepEqual(args.where, { id: 3 });
    return { ...staff, createdAt: new Date(0), region: null, district: { id: 2, name: "Ho" } };
  });
  const res = response();
  await handlerFor("/profile", "get")({}, res);
  assert.equal(res.code, 200);
  assert.equal((res.body as { data: { email: string } }).data.email, "ama@example.com");
});

test("staff change their password and other sessions are revoked, keeping this one", async (t) => {
  const passwordHash = await argon2.hash("Old-Password-123!");
  stub(t, prisma.user, "findUnique", async () => ({ ...staff, passwordHash }));
  const writes = stubWrites(t);

  const res = response();
  await changePassword(
    request(
      { currentPassword: "Old-Password-123!", newPassword: STRONG },
      { [env.REFRESH_COOKIE_NAME]: "current-token" },
    ),
    res,
  );

  assert.equal(res.code, 200);
  const updated = writes.update.mock.calls[0]?.arguments[0] as {
    data: { passwordHash: string };
  };
  assert.ok(await argon2.verify(updated.data.passwordHash, STRONG));
  const revoked = writes.revoke.mock.calls[0]?.arguments[0] as { where: unknown };
  assert.deepEqual(revoked.where, {
    userId: 3,
    revokedAt: null,
    tokenHash: { not: hashRefreshToken("current-token") },
  });
});

test("a wrong current password is rejected", async (t) => {
  const passwordHash = await argon2.hash("Old-Password-123!");
  stub(t, prisma.user, "findUnique", async () => ({ ...staff, passwordHash }));
  const writes = stubWrites(t);

  const res = response();
  await changePassword(request({ currentPassword: "nope", newPassword: STRONG }), res);

  assert.equal(res.code, 400);
  assert.equal(writes.transaction.mock.callCount(), 0);
});

test("a weak new password is rejected before checking the account", async (t) => {
  const lookup = stub(t, prisma.user, "findUnique", async () => assert.fail("must not query"));
  const writes = stubWrites(t);

  const res = response();
  await changePassword(request({ currentPassword: "x", newPassword: "short" }), res);

  assert.equal(res.code, 400);
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(writes.transaction.mock.callCount(), 0);
});
