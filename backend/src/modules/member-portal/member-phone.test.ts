import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { prisma } from "../../lib/prisma.js";
import { routeHandler, stub } from "../../test/fixtures.js";
import { hashMemberPassword } from "../member-auth/member-auth.tokens.js";
import { memberPortalRouter } from "./member-portal.routes.js";

function response() {
  return {
    locals: { member: { id: 7, controllerId: "123456" } },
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

function request(body: unknown) {
  return { body, get: () => undefined };
}

const updatePhone = routeHandler(memberPortalRouter, "/phone", "patch");

function stubWrites(t: TestContext) {
  const update = stub(t, prisma.member, "update", (args: unknown) => args);
  const audit = stub(t, prisma.auditLog, "create", async (args: unknown) => args);
  return { update, audit };
}

test("a member updates their phone directly without a change request", async (t) => {
  const passwordHash = await hashMemberPassword("correct-password");
  stub(t, prisma.member, "findUnique", async (args: { where: { id?: number; phone?: string } }) =>
    args.where.id === 7 ? { id: 7, phone: "0200000000", passwordHash } : null,
  );
  const changeRequest = stub(t, prisma.memberChangeRequest, "create", async () =>
    assert.fail("phone updates must not create a change request"),
  );
  const writes = stubWrites(t);

  const res = response();
  await updatePhone(request({ phone: " 0244000000 ", currentPassword: "correct-password" }), res);

  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { success: true, data: { phone: "0244000000" } });
  assert.deepEqual(writes.update.mock.calls[0]?.arguments[0], {
    where: { id: 7 },
    data: { phone: "0244000000", phoneVerifiedAt: null },
  });
  assert.equal(writes.audit.mock.callCount(), 1);
  assert.equal(changeRequest.mock.callCount(), 0);
});

test("a wrong current password leaves the phone unchanged", async (t) => {
  const passwordHash = await hashMemberPassword("correct-password");
  stub(t, prisma.member, "findUnique", async () => ({
    id: 7,
    phone: "0200000000",
    passwordHash,
  }));
  const writes = stubWrites(t);

  const res = response();
  await updatePhone(request({ phone: "0244000000", currentPassword: "wrong" }), res);

  assert.equal(res.code, 400);
  assert.equal(writes.update.mock.callCount(), 0);
});

test("a phone number already used by another membership is rejected", async (t) => {
  stub(t, prisma.member, "findUnique", async (args: { where: { id?: number; phone?: string } }) =>
    args.where.id === 7 ? { id: 7, phone: "0200000000", passwordHash: null } : { id: 99 },
  );
  const writes = stubWrites(t);

  const res = response();
  await updatePhone(request({ phone: "0244000000" }), res);

  assert.equal(res.code, 409);
  assert.equal(writes.update.mock.callCount(), 0);
});

test("a duplicate caught only at the database (P2002) still gets a clean 409", async (t) => {
  stub(t, prisma.member, "findUnique", async (args: { where: { id?: number; phone?: string } }) =>
    args.where.id === 7 ? { id: 7, phone: "0200000000", passwordHash: null } : null,
  );
  stub(t, prisma.member, "update", async () => {
    const error = new Error("Unique constraint failed") as Error & { code: string };
    error.code = "P2002";
    throw error;
  });
  const audit = stub(t, prisma.auditLog, "create", async (args: unknown) => args);

  const res = response();
  await updatePhone(request({ phone: "0244000000" }), res);

  assert.equal(res.code, 409);
  assert.equal(audit.mock.callCount(), 0);
});

test("too short a phone number is rejected", async (t) => {
  const writes = stubWrites(t);
  const res = response();
  await updatePhone(request({ phone: "12345" }), res);
  assert.equal(res.code, 400);
  assert.equal(writes.update.mock.callCount(), 0);
});
