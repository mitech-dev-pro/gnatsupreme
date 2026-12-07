import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { postHandler, stub } from "../../test/fixtures.js";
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

function request(params: Record<string, string>, body: unknown) {
  return { params, body, get: () => undefined };
}

const confirm = postHandler(memberPortalRouter, "/spouse-link/:spouseId/confirm");

function stubWrites(t: TestContext) {
  const transaction = stub(
    t,
    prisma,
    "$transaction",
    async (callback: (tx: typeof prisma) => Promise<unknown>) => callback(prisma),
  );
  const create = stub(t, prisma.spouse, "create", async (args: unknown) => args);
  const updateSpouse = stub(t, prisma.spouse, "update", async (args: unknown) => args);
  const updateMember = stub(t, prisma.member, "update", async (args: unknown) => args);
  const audit = stub(t, prisma.auditLog, "create", async (args: unknown) => args);
  return { transaction, create, updateSpouse, updateMember, audit };
}

test("accepting creates a mirrored, already-confirmed Spouse row and marks the original confirmed", async (t) => {
  stub(
    t,
    prisma.spouse,
    "findFirst",
    async (args: { where: { id?: number; linkedMemberId?: number } }) =>
      args.where.id === 13 && args.where.linkedMemberId === 7
        ? {
            id: 13,
            member: {
              id: 20,
              controllerId: "GLORIA1",
              fullName: "Gloria Adubea",
              ghanaCardId: "GHA-012345678-9",
            },
          }
        : null,
  );
  stub(t, prisma.member, "findUnique", async () => ({ spouse: null }));
  const writes = stubWrites(t);

  const res = response();
  await confirm(request({ spouseId: "13" }, { accept: true }), res);

  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { success: true, data: { accepted: true } });
  assert.deepEqual(writes.create.mock.calls[0]?.arguments[0], {
    data: {
      memberId: 7,
      fullName: "Gloria Adubea",
      ghanaCardId: "GHA-012345678-9",
      linkedMemberId: 20,
      linkConfirmation: "CONFIRMED",
    },
  });
  assert.deepEqual(writes.updateMember.mock.calls[0]?.arguments[0], {
    where: { id: 7 },
    data: { spouseDeclarationStatus: "HAS_SPOUSE" },
  });
  assert.deepEqual(writes.updateSpouse.mock.calls[0]?.arguments[0], {
    where: { id: 13 },
    data: { linkConfirmation: "CONFIRMED" },
  });
  assert.equal(writes.audit.mock.callCount(), 1);
});

test("accepting is rejected when the member already has a spouse on record", async (t) => {
  stub(t, prisma.spouse, "findFirst", async () => ({
    id: 13,
    member: {
      id: 20,
      controllerId: "GLORIA1",
      fullName: "Gloria Adubea",
      ghanaCardId: "GHA-012345678-9",
    },
  }));
  stub(t, prisma.member, "findUnique", async () => ({ spouse: { id: 99, linkedMemberId: 555 } }));
  const writes = stubWrites(t);

  const res = response();
  await confirm(request({ spouseId: "13" }, { accept: true }), res);

  assert.equal(res.code, 409);
  assert.equal(writes.create.mock.callCount(), 0);
});

test("a mutual declaration (both sides already named each other) is settled by confirming both rows, not blocked", async (t) => {
  stub(t, prisma.spouse, "findFirst", async () => ({
    id: 13,
    member: {
      id: 20,
      controllerId: "GLORIA1",
      fullName: "Gloria Adubea",
      ghanaCardId: "GHA-012345678-9",
    },
  }));
  // This member's OWN existing spouse row already points at the same declarer (id 20) --
  // confirmed via linkedMemberId, not by comparing names (which may differ/typo between sides).
  stub(t, prisma.member, "findUnique", async () => ({ spouse: { id: 99, linkedMemberId: 20 } }));
  stub(t, prisma, "$transaction", async (queries: unknown[]) => Promise.all(queries));
  const updateSpouse = stub(t, prisma.spouse, "update", async (args: unknown) => args);
  const create = stub(t, prisma.spouse, "create", async () =>
    assert.fail("a mutual declaration must not create a new row"),
  );
  const audit = stub(t, prisma.auditLog, "create", async (args: unknown) => args);

  const res = response();
  await confirm(request({ spouseId: "13" }, { accept: true }), res);

  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { success: true, data: { accepted: true } });
  assert.equal(create.mock.callCount(), 0);
  assert.deepEqual(updateSpouse.mock.calls[0]?.arguments[0], {
    where: { id: 99 },
    data: { linkConfirmation: "CONFIRMED" },
  });
  assert.deepEqual(updateSpouse.mock.calls[1]?.arguments[0], {
    where: { id: 13 },
    data: { linkConfirmation: "CONFIRMED" },
  });
  assert.equal(audit.mock.callCount(), 1);
});

test("declining marks the original row declined and never touches this member's own record", async (t) => {
  stub(t, prisma.spouse, "findFirst", async () => ({
    id: 13,
    member: {
      id: 20,
      controllerId: "GLORIA1",
      fullName: "Gloria Adubea",
      ghanaCardId: "GHA-012345678-9",
    },
  }));
  const writes = stubWrites(t);

  const res = response();
  await confirm(request({ spouseId: "13" }, { accept: false }), res);

  assert.equal(res.code, 200);
  assert.deepEqual(res.body, { success: true, data: { accepted: false } });
  assert.equal(writes.create.mock.callCount(), 0);
  assert.deepEqual(writes.updateSpouse.mock.calls[0]?.arguments[0], {
    where: { id: 13 },
    data: { linkConfirmation: "DECLINED" },
  });
  assert.equal(writes.audit.mock.callCount(), 1);
});

test("a spouse row not linked to this member is not found", async (t) => {
  stub(t, prisma.spouse, "findFirst", async () => null);
  const writes = stubWrites(t);

  const res = response();
  await confirm(request({ spouseId: "999" }, { accept: true }), res);

  assert.equal(res.code, 404);
  assert.equal(writes.create.mock.callCount(), 0);
});

test("a ghanaCardId race during confirmation reports the real violated field, not a generic message", async (t) => {
  stub(t, prisma.spouse, "findFirst", async () => ({
    id: 13,
    member: {
      id: 20,
      controllerId: "GLORIA1",
      fullName: "Gloria Adubea",
      ghanaCardId: "GHA-012345678-9",
    },
  }));
  stub(t, prisma.member, "findUnique", async () => ({ spouse: null }));
  stub(t, prisma, "$transaction", async (callback: (tx: typeof prisma) => Promise<unknown>) =>
    callback(prisma),
  );
  stub(t, prisma.spouse, "create", async () => {
    throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "test",
      meta: { target: ["ghana_card_id"] },
    });
  });
  const audit = stub(t, prisma.auditLog, "create", async (args: unknown) => args);

  const res = response();
  await confirm(request({ spouseId: "13" }, { accept: true }), res);

  assert.equal(res.code, 409);
  assert.deepEqual(res.body, {
    success: false,
    message: "Ghana Card ID is already in use by another record.",
  });
  assert.equal(audit.mock.callCount(), 0);
});
