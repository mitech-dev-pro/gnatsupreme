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

const updateEmail = routeHandler(memberPortalRouter, "/email", "patch");

function stubWrites(t: TestContext) {
  const update = stub(t, prisma.member, "update", (args: unknown) => args);
  const consumeTokens = stub(
    t,
    prisma.memberPasswordResetToken,
    "updateMany",
    (args: unknown) => args,
  );
  const transaction = stub(t, prisma, "$transaction", async (operations: unknown[]) => operations);
  const audit = stub(t, prisma.auditLog, "create", async (args: unknown) => args);
  return { update, consumeTokens, transaction, audit };
}

test("a member updates their email directly without a change request", async (t) => {
  const passwordHash = await hashMemberPassword("correct-password");
  stub(t, prisma.member, "findUnique", async (args: { where: { id?: number; email?: string } }) =>
    args.where.id === 7 ? { id: 7, email: "old@example.com", passwordHash } : null,
  );
  const changeRequest = stub(t, prisma.memberChangeRequest, "create", async () =>
    assert.fail("email updates must not create a change request"),
  );
  const writes = stubWrites(t);

  const res = response();
  await updateEmail(
    request({ email: " New@Example.com ", currentPassword: "correct-password" }),
    res,
  );

  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { success: true, data: { email: "new@example.com" } });
  assert.deepEqual(writes.update.mock.calls[0]?.arguments[0], {
    where: { id: 7 },
    data: { email: "new@example.com" },
  });
  const consumed = writes.consumeTokens.mock.calls[0]?.arguments[0] as {
    where: unknown;
    data: { consumedAt: Date };
  };
  assert.deepEqual(consumed.where, { memberId: 7, consumedAt: null });
  assert.ok(consumed.data.consumedAt instanceof Date);
  assert.equal(writes.audit.mock.callCount(), 1);
  assert.equal(changeRequest.mock.callCount(), 0);
});

test("a wrong current password leaves the email unchanged", async (t) => {
  const passwordHash = await hashMemberPassword("correct-password");
  stub(t, prisma.member, "findUnique", async () => ({
    id: 7,
    email: "old@example.com",
    passwordHash,
  }));
  const writes = stubWrites(t);

  const res = response();
  await updateEmail(request({ email: "new@example.com", currentPassword: "wrong" }), res);

  assert.equal(res.code, 400);
  assert.equal(writes.transaction.mock.callCount(), 0);
});

test("an email already used by another membership is rejected", async (t) => {
  stub(t, prisma.member, "findUnique", async (args: { where: { id?: number; email?: string } }) =>
    args.where.id === 7 ? { id: 7, email: "old@example.com", passwordHash: null } : { id: 99 },
  );
  const writes = stubWrites(t);

  const res = response();
  await updateEmail(request({ email: "taken@example.com" }), res);

  assert.equal(res.code, 409);
  assert.equal(writes.transaction.mock.callCount(), 0);
});

test("an invalid email address is rejected", async (t) => {
  const writes = stubWrites(t);
  const res = response();
  await updateEmail(request({ email: "not-an-email" }), res);
  assert.equal(res.code, 400);
  assert.equal(writes.transaction.mock.callCount(), 0);
});
