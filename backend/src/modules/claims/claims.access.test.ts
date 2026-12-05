import { stub, routeHandler } from "../../test/fixtures.js";
import type { Prisma } from "../../generated/prisma/client.js";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import { claimsRouter } from "./claims.routes.js";
import { prisma } from "../../lib/prisma.js";
import { claimsProvider } from "./mankrado.provider.js";
import { authenticate } from "../../middleware/authenticate.js";
import { memberUploadDirectory } from "../files/file.storage.js";

const user = { id: 1, role: "DISTRICT_ADMIN", districtIds: [9], regionIds: [] };
function response() {
  return {
    locals: { user },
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
test("claims router requires authentication before endpoint handlers", async () => {
  assert.equal(claimsRouter.stack[0]?.handle, authenticate);
  const res = response();
  await authenticate(
    { header: () => undefined } as unknown as import("express").Request,
    res as unknown as import("express").Response,
    () => assert.fail("must not pass"),
  );
  assert.equal(res.code, 401);
});
test("out-of-scope history cannot call Mankrado", async (t) => {
  stub(
    t,
    prisma.member,
    "findFirst",
    async (args: Prisma.MemberFindFirstArgs & { where: Prisma.MemberWhereInput }) => {
      assert.equal(args.where.controllerId, "123456");
      assert.deepEqual(args.where.districtId, { in: [9] });
      return null;
    },
  );
  const remote = t.mock.method(claimsProvider, "history", async () => []);
  const res = response();
  await routeHandler(claimsRouter, "/history/:staffId")({ params: { staffId: "123456" } }, res);
  assert.equal(res.code, 404);
  assert.equal(remote.mock.callCount(), 0);
});
test("external detail access requires a locally associated, scoped Mankrado claim", async (t) => {
  stub(
    t,
    prisma.externalClaimSubmission,
    "findFirst",
    async (
      args: Prisma.ExternalClaimSubmissionFindFirstArgs & {
        where: Prisma.ExternalClaimSubmissionWhereInput;
      },
    ) => {
      assert.equal(args.where.externalClaimId, "MK-1");
      assert.equal(args.where.provider, "Claims System");
      assert.deepEqual(args.where.member?.is?.districtId, { in: [9] });
      return null;
    },
  );
  const remote = t.mock.method(claimsProvider, "details", async () => ({
    id: "MK-1",
    claimNumber: "MC-1",
    name: null,
    claimDate: null,
    amountPayable: null,
    rejectReason: null,
  }));
  const res = response();
  await routeHandler(claimsRouter, "/claimdetails/:externalId")(
    { params: { externalId: "MK-1" } },
    res,
  );
  assert.equal(res.code, 404);
  assert.equal(remote.mock.callCount(), 0);
});
test("authorized history is returned but mismatched member data is rejected", async (t) => {
  stub(t, prisma.member, "findFirst", async () => ({ id: 1 }));
  const remote = t.mock.method(claimsProvider, "history", async () => [
    { id: "MK-1", staffId: "123456" },
  ]);
  const res = response();
  await routeHandler(claimsRouter, "/history/:staffId")({ params: { staffId: "123456" } }, res);
  assert.equal(res.code, 200);
  assert.equal((res.body as { data: { id: string }[] }).data[0]?.id, "MK-1");
  remote.mock.mockImplementation(async () => [{ id: "OTHER", staffId: "999999" }]);
  const other = response();
  await routeHandler(claimsRouter, "/history/:staffId")({ params: { staffId: "123456" } }, other);
  assert.equal(other.code, 502);
  assert.equal((other.body as { data?: unknown }).data, undefined);
});
test("detail sync stores external status without changing local review status", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
    id: 1,
    externalClaimId: "MK-1",
    member: { controllerId: "123456" },
  }));
  t.mock.method(claimsProvider, "details", async () => ({
    id: "MK-1",
    claimNumber: "MC-1",
    name: "Test Member",
    claimDate: null,
    amountPayable: "8095.64",
    rejectReason: null,
    staffId: "123456",
    status: "ASSESSING",
  }));
  stub(
    t,
    prisma.externalClaimSubmission,
    "update",
    async (
      args: Prisma.ExternalClaimSubmissionUpdateArgs & {
        where: Prisma.ExternalClaimSubmissionWhereInput;
      },
    ) => {
      assert.equal(args.data.externalStatus, "ASSESSING");
      assert.equal(args.data.status, undefined);
      assert.deepEqual(args.data.externalAssessment, {
        claimNumber: "MC-1",
        name: "Test Member",
        claimDate: null,
        amountPayable: "8095.64",
        status: "ASSESSING",
        rejectReason: null,
      });
      assert.equal(args.data.estimatedAmount, undefined);
      assert.equal(args.data.claimDetails, undefined);
      assert.ok(args.data.lastSyncedAt instanceof Date);
      return {};
    },
  );
  const res = response();
  await routeHandler(claimsRouter, "/claimdetails/:externalId")(
    { params: { externalId: "MK-1" } },
    res,
  );
  assert.equal(res.code, 200);
  assert.ok((res.body as { data: { lastSyncedAt: Date } }).data.lastSyncedAt instanceof Date);
});

test("unconfirmed retry requires acknowledgment before contacting history or sending", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
    id: 1,
    deliveryState: "UNKNOWN",
    member: { controllerId: "123456" },
  }));
  t.mock.method(claimsProvider, "isConfigured", () => true);
  const history = t.mock.method(claimsProvider, "history", async () => []);
  const send = t.mock.method(claimsProvider, "createSubmission", async () => {
    throw new Error("must not send");
  });
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/send")({ params: { id: "1" }, body: {} }, res);
  assert.equal(res.code, 409);
  assert.equal(history.mock.callCount(), 0);
  assert.equal(send.mock.callCount(), 0);
});

test("unconfirmed retry is blocked and audited when scoped history is unavailable", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
    id: 1,
    deliveryState: "UNKNOWN",
    member: { controllerId: "123456" },
  }));
  t.mock.method(claimsProvider, "isConfigured", () => true);
  t.mock.method(claimsProvider, "history", async () => {
    throw new Error("offline");
  });
  stub(t, prisma.auditLog, "create", async () => ({}));
  const send = t.mock.method(claimsProvider, "createSubmission", async () => {
    throw new Error("must not send");
  });
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/send")(
    { params: { id: "1" }, body: { historyChecked: true } },
    res,
  );
  assert.equal(res.code, 503);
  assert.equal(send.mock.callCount(), 0);
});

for (const history of [[], [{ id: "other", claimNumber: "MC-OTHER", staffId: "123456" }]]) {
  test(`unconfirmed retry accepts a successful ${history.length ? "populated" : "empty"} history and preserves the delivery lock`, async (t) => {
    stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
      id: 1,
      deliveryState: "UNKNOWN",
      member: { controllerId: "123456" },
    }));
    t.mock.method(claimsProvider, "isConfigured", () => true);
    t.mock.method(claimsProvider, "history", async (staffId: string) => {
      assert.equal(staffId, "123456");
      return history;
    });
    stub(
      t,
      prisma.externalClaimSubmission,
      "updateMany",
      async (args: Prisma.ExternalClaimSubmissionUpdateManyArgs) => {
        assert.equal(args.where?.deliveryState, "UNKNOWN");
        return { count: 0 }; // Another attempt already holds the delivery lock.
      },
    );
    stub(t, prisma.externalClaimSubmission, "findUniqueOrThrow", async () => ({
      id: 1,
      deliveryState: "SENDING",
    }));
    stub(t, prisma.auditLog, "create", async () => ({}));
    const send = t.mock.method(claimsProvider, "createSubmission", async () => {
      throw new Error("must not send twice");
    });
    const res = response();
    await routeHandler(claimsRouter, "/submissions/:id/send")(
      { params: { id: "1" }, body: { historyChecked: true } },
      res,
    );
    assert.equal(res.code, 200);
    assert.equal(send.mock.callCount(), 0);
  });
}

test("unconfirmed retry is blocked when history shows an active claim for the same claimant", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
    id: 1,
    deliveryState: "UNKNOWN",
    claimantName: "Kwame Mensah",
    member: { controllerId: "123456" },
  }));
  t.mock.method(claimsProvider, "isConfigured", () => true);
  t.mock.method(claimsProvider, "history", async () => [
    {
      id: "other",
      claimNumber: "MC-OTHER",
      staffId: "123456",
      name: "KWAME  mensah",
      status: "Pending",
    },
  ]);
  const audit = stub(t, prisma.auditLog, "create", async () => ({}));
  const send = t.mock.method(claimsProvider, "createSubmission", async () => {
    throw new Error("must not send");
  });
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/send")(
    { params: { id: "1" }, body: { historyChecked: true } },
    res,
  );
  assert.equal(res.code, 409);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(audit.mock.callCount(), 1);
  assert.deepEqual((res.body as { possibleDuplicate: unknown }).possibleDuplicate, {
    claimNumber: "MC-OTHER",
    name: "KWAME  mensah",
  });
});

test("unconfirmed retry proceeds when the only name match in history was rejected", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
    id: 1,
    deliveryState: "UNKNOWN",
    claimantName: "Kwame Mensah",
    member: { controllerId: "123456" },
  }));
  t.mock.method(claimsProvider, "isConfigured", () => true);
  t.mock.method(claimsProvider, "history", async () => [
    {
      id: "other",
      claimNumber: "MC-OTHER",
      staffId: "123456",
      name: "Kwame Mensah",
      status: "Rejected",
    },
  ]);
  stub(
    t,
    prisma.externalClaimSubmission,
    "updateMany",
    async () => ({ count: 0 }), // Another attempt already holds the delivery lock -- irrelevant here.
  );
  stub(t, prisma.externalClaimSubmission, "findUniqueOrThrow", async () => ({
    id: 1,
    deliveryState: "SENDING",
  }));
  stub(t, prisma.auditLog, "create", async () => ({}));
  const send = t.mock.method(claimsProvider, "createSubmission", async () => {
    throw new Error("must not send");
  });
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/send")(
    { params: { id: "1" }, body: { historyChecked: true } },
    res,
  );
  assert.equal(res.code, 200);
  assert.equal(send.mock.callCount(), 0);
});

test("confirmNoDuplicate without a note is rejected before touching history", async (t) => {
  const history = t.mock.method(claimsProvider, "history", async () => {
    throw new Error("must not check history");
  });
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/send")(
    { params: { id: "1" }, body: { historyChecked: true, confirmNoDuplicate: true } },
    res,
  );
  assert.equal(res.code, 400);
  assert.equal(history.mock.callCount(), 0);
});

test("a confirmed-not-a-duplicate override proceeds past a likely match and is audited alongside the delivery", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
    id: 1,
    deliveryState: "UNKNOWN",
    claimantName: "Kwame Mensah",
    member: { controllerId: "123456" },
  }));
  t.mock.method(claimsProvider, "isConfigured", () => true);
  t.mock.method(claimsProvider, "history", async () => [
    {
      id: "other",
      claimNumber: "MC-OTHER",
      staffId: "123456",
      name: "KWAME  mensah",
      status: "Pending",
    },
  ]);
  stub(t, prisma.externalClaimSubmission, "updateMany", async () => ({ count: 0 }));
  stub(t, prisma.externalClaimSubmission, "findUniqueOrThrow", async () => ({
    id: 1,
    deliveryState: "SENDING",
  }));
  const audit = stub(t, prisma.auditLog, "create", async (args: Prisma.AuditLogCreateArgs) => {
    assert.ok(
      ["CLAIM_RETRY_DUPLICATE_OVERRIDDEN", "CLAIM_DELIVERY_RECORDED"].includes(
        args.data.action as string,
      ),
    );
    return {};
  });
  const send = t.mock.method(claimsProvider, "createSubmission", async () => {
    throw new Error("must not send twice");
  });
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/send")(
    {
      params: { id: "1" },
      body: {
        historyChecked: true,
        confirmNoDuplicate: true,
        note: "Confirmed with the insurer: this is a different claim",
      },
    },
    res,
  );
  assert.equal(res.code, 200);
  assert.equal(send.mock.callCount(), 0);
  assert.equal(audit.mock.callCount(), 2);
});

test("possible-matches lists Claims Portal history annotated with already-linked and likely-match flags", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
    id: 1,
    memberId: 7,
    claimantName: "Kwame Mensah",
    member: { controllerId: "123456" },
  }));
  t.mock.method(claimsProvider, "history", async () => [
    { id: "MC-1", claimNumber: "MC-1", staffId: "123456", name: "Kwame Mensah", status: "Pending" },
    {
      id: "MC-2",
      claimNumber: "MC-2",
      staffId: "123456",
      name: "Someone Else",
      status: "Completed",
    },
  ]);
  stub(
    t,
    prisma.externalClaimSubmission,
    "findMany",
    async (args: Prisma.ExternalClaimSubmissionFindManyArgs) => {
      assert.equal(args.where?.memberId, 7);
      return [{ externalClaimId: "MC-2" }];
    },
  );
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/possible-matches")(
    { params: { id: "1" } },
    res,
  );
  assert.equal(res.code, 200);
  const data = (
    res.body as { data: { id: string; alreadyLinked: boolean; likelyMatch: boolean }[] }
  ).data;
  assert.equal(data.find((item) => item.id === "MC-1")?.alreadyLinked, false);
  assert.equal(data.find((item) => item.id === "MC-1")?.likelyMatch, true);
  assert.equal(data.find((item) => item.id === "MC-2")?.alreadyLinked, true);
  assert.equal(data.find((item) => item.id === "MC-2")?.likelyMatch, false);
});

test("linking a claim to an external ID records it and refuses a claim number already used elsewhere", async (t) => {
  stub(
    t,
    prisma.externalClaimSubmission,
    "findFirst",
    async (
      args: Prisma.ExternalClaimSubmissionFindFirstArgs & {
        where: Prisma.ExternalClaimSubmissionWhereInput;
      },
    ) => {
      if (args.where.externalClaimId === "MC-1") return { id: 2 };
      assert.equal(args.where.deliveryState, "UNKNOWN");
      assert.equal(args.where.externalClaimId, null);
      return {
        id: 1,
        memberId: 7,
        member: { fullName: "Kwame Mensah", districtId: 9, district: null },
      };
    },
  );
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/link")(
    { params: { id: "1" }, body: { externalClaimId: "MC-1" } },
    res,
  );
  assert.equal(res.code, 409);
  assert.match((res.body as { message: string }).message, /already linked to claim #2/);
});

test("linking an unmatched external ID succeeds and is audited", async (t) => {
  stub(
    t,
    prisma.externalClaimSubmission,
    "findFirst",
    async (
      args: Prisma.ExternalClaimSubmissionFindFirstArgs & {
        where: Prisma.ExternalClaimSubmissionWhereInput;
      },
    ) => {
      if (args.where.externalClaimId === "MC-9") return null;
      return {
        id: 1,
        memberId: 7,
        member: { fullName: "Kwame Mensah", districtId: 9, district: null },
      };
    },
  );
  stub(
    t,
    prisma.externalClaimSubmission,
    "update",
    async (args: Prisma.ExternalClaimSubmissionUpdateArgs) => {
      assert.equal(args.data.deliveryState, "ACCEPTED");
      assert.equal(args.data.externalClaimId, "MC-9");
      return { id: 1, deliveryState: "ACCEPTED", externalClaimId: "MC-9" };
    },
  );
  const audit = stub(t, prisma.auditLog, "create", async () => ({}));
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/link")(
    { params: { id: "1" }, body: { externalClaimId: "MC-9" } },
    res,
  );
  assert.equal(res.code, 200);
  assert.equal(audit.mock.callCount(), 1);
});

test("bulk send only retries NOT_SENT/FAILED claims, excludes UNKNOWN and out-of-scope ids, and summarizes mixed outcomes", async (t) => {
  t.mock.method(claimsProvider, "isConfigured", () => true);
  const filename = `${randomUUID()}.pdf`;
  const absolute = path.join(memberUploadDirectory, filename);
  await writeFile(absolute, "%PDF-1.4 test");
  t.after(() => unlink(absolute));
  const baseRow = {
    source: "STAFF",
    reviewedAt: null,
    reviewNote: null,
    status: "PENDING",
    provider: "Claims System",
    claimType: "HOSPITALIZATION",
    claimantType: "MEMBER",
    claimantName: "Test Member",
    claimantIdType: "GHANA_CARD",
    claimantIdNumber: "TEST",
    claimantContact: { primaryPhone: "0200000000" },
    claimDetails: {
      hospitalName: "Test",
      admissionDate: "2026-01-01",
      dischargeDate: "2026-01-12",
    },
    paymentMethod: "CHEQUE",
    paymentDetails: {},
    notes: null,
    documentIds: [1] as number[],
    member: { id: 7, controllerId: "123456", fullName: "Test Member" },
    memberId: 7,
  };
  const rows = new Map<number, Record<string, unknown>>([
    [1, { ...baseRow, id: 1, deliveryState: "NOT_SENT" }],
    [2, { ...baseRow, id: 2, deliveryState: "FAILED", claimantName: "Fail Member" }],
    [4, { ...baseRow, id: 4, deliveryState: "UNKNOWN" }],
  ]);
  stub(
    t,
    prisma.externalClaimSubmission,
    "findFirst",
    async (args: Prisma.ExternalClaimSubmissionFindFirstArgs & { where: { id: number } }) => {
      const row = rows.get(args.where.id);
      if (!row || !["NOT_SENT", "FAILED"].includes(row.deliveryState as string)) return null;
      return row;
    },
  );
  stub(
    t,
    prisma.externalClaimSubmission,
    "updateMany",
    async (args: Prisma.ExternalClaimSubmissionUpdateManyArgs & { where: { id: number } }) => {
      const row = rows.get(args.where.id);
      if (!row) return { count: 0 };
      Object.assign(row, args.data);
      return { count: 1 };
    },
  );
  stub(
    t,
    prisma.externalClaimSubmission,
    "findUniqueOrThrow",
    async (args: { where: { id: number } }) => ({ ...rows.get(args.where.id) }),
  );
  stub(
    t,
    prisma.externalClaimSubmission,
    "update",
    async (args: Prisma.ExternalClaimSubmissionUpdateArgs & { where: { id: number } }) => {
      const row = rows.get(args.where.id)!;
      Object.assign(row, args.data);
      return { ...row };
    },
  );
  stub(t, prisma.storedFile, "findMany", async () => [
    {
      id: 1,
      slotKey: "dischargeSummaryOrBill",
      originalName: "discharge.pdf",
      mimeType: "application/pdf",
      sizeBytes: 13,
      storagePath: `member-files/${filename}`,
    },
  ]);
  const audit = stub(t, prisma.auditLog, "create", async () => ({}));
  t.mock.method(claimsProvider, "createSubmission", async (input: { claimantName: string }) => {
    if (input.claimantName === "Fail Member") throw new Error("boom");
    return { externalClaimId: "MK-1", status: "SUBMITTED" as const };
  });
  const res = response();
  await routeHandler(
    claimsRouter,
    "/submissions/bulk/send",
    "post",
  )({ body: { claimIds: [1, 2, 3, 4] } }, res);
  assert.equal(res.code, 200);
  const data = (
    res.body as {
      data: {
        requested: number;
        succeeded: number;
        accepted: number;
        results: { id: number; success: boolean; deliveryState?: string }[];
      };
    }
  ).data;
  assert.equal(data.requested, 4);
  assert.equal(data.accepted, 1);
  assert.equal(data.succeeded, 2);
  assert.equal(data.results.find((item) => item.id === 1)?.deliveryState, "ACCEPTED");
  assert.equal(data.results.find((item) => item.id === 2)?.deliveryState, "UNKNOWN");
  assert.equal(data.results.find((item) => item.id === 3)?.success, false);
  assert.equal(data.results.find((item) => item.id === 4)?.success, false);
  assert.equal(audit.mock.callCount(), 2);
});

function existingHospitalizationClaim() {
  return {
    id: 1,
    claimType: "HOSPITALIZATION",
    memberId: 7,
    claimantIdNumber: "GHA-000000000-0",
    claimantContact: { fullName: "Old Name", nationality: "Ghanaian" },
    claimDetails: {
      subjectName: "Old Subject",
      hospitalName: "Old Hospital",
      admissionDate: "2026-08-01T00:00:00.000Z",
      dischargeDate: "2026-08-12T00:00:00.000Z",
      reason: "Old reason",
    },
    paymentDetails: {},
    notes: null,
    member: { fullName: "Test Member", districtId: 9, district: null },
  };
}
const editBody = {
  claimType: "HOSPITALIZATION",
  claimantIdNumber: "GHA-123456789-0",
  claimantContact: {
    fullName: "Kwame Mensah",
    primaryPhone: "0244000000",
    nationality: "Ghanaian",
  },
  claimDetails: {
    subjectName: "Kwame Mensah",
    hospitalName: "Test Hospital",
    admissionDate: "2026-08-01",
    dischargeDate: "2026-08-12",
    reason: "Test hospitalization",
  },
  paymentDetails: {},
};

test("editing a claim stuck in an unconfirmed state corrects the stored data and audits it", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => existingHospitalizationClaim());
  const update = stub(
    t,
    prisma.externalClaimSubmission,
    "update",
    async (args: Prisma.ExternalClaimSubmissionUpdateArgs) => {
      assert.equal(args.data.claimantIdNumber, "GHA-123456789-0");
      assert.deepEqual(args.data.claimantContact, editBody.claimantContact);
      assert.equal((args.data.claimDetails as { subjectName: string }).subjectName, "Kwame Mensah");
      return { id: 1 };
    },
  );
  const audit = stub(t, prisma.auditLog, "create", async (args: Prisma.AuditLogCreateArgs) => {
    assert.equal(args.data.action, "CLAIM_DETAILS_EDITED");
    return {};
  });
  const res = response();
  await routeHandler(
    claimsRouter,
    "/submissions/:id",
    "patch",
  )({ params: { id: "1" }, body: editBody }, res);
  assert.equal(res.code, 200);
  assert.equal(update.mock.callCount(), 1);
  assert.equal(audit.mock.callCount(), 1);
});

test("editing a claim that is no longer in a correctable state is refused", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => null);
  const res = response();
  await routeHandler(
    claimsRouter,
    "/submissions/:id",
    "patch",
  )({ params: { id: "1" }, body: editBody }, res);
  assert.equal(res.code, 409);
});

test("editing cannot change the claim type", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => existingHospitalizationClaim());
  const res = response();
  await routeHandler(
    claimsRouter,
    "/submissions/:id",
    "patch",
  )({ params: { id: "1" }, body: { ...editBody, claimType: "DEATH" } }, res);
  assert.equal(res.code, 400);
});

test("editing a hospitalization claim below the minimum-night eligibility is rejected", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => existingHospitalizationClaim());
  const res = response();
  await routeHandler(
    claimsRouter,
    "/submissions/:id",
    "patch",
  )(
    {
      params: { id: "1" },
      body: {
        ...editBody,
        claimDetails: { ...editBody.claimDetails, dischargeDate: "2026-08-03" },
      },
    },
    res,
  );
  assert.equal(res.code, 400);
});

test("saved-claim recovery is scoped and only reaches a claim in a deliverable state", async (t) => {
  const history = t.mock.method(claimsProvider, "history", async () => []);
  stub(
    t,
    prisma.externalClaimSubmission,
    "findFirst",
    async (
      args: Prisma.ExternalClaimSubmissionFindFirstArgs & {
        where: Prisma.ExternalClaimSubmissionWhereInput;
      },
    ) => {
      // NOT_SENT (never attempted) plus FAILED/UNKNOWN (a previous attempt that was rejected or
      // never got a confirmed outcome) are all retryable from here -- SENDING and ACCEPTED are
      // deliberately not in this set, since a delivery already in flight or already accepted
      // must never be reachable through this route. See claims.delivery.test.ts for deliverClaim's
      // own enforcement of the same boundary.
      assert.deepEqual(args.where.deliveryState, { in: ["NOT_SENT", "FAILED", "UNKNOWN"] });
      assert.equal(args.where.provider, "Claims System");
      assert.deepEqual(args.where.member?.is?.districtId, { in: [9] });
      assert.deepEqual(args.where.OR?.[1], { source: "MEMBER_PORTAL", reviewedAt: { not: null } });
      return null;
    },
  );
  const remote = t.mock.method(claimsProvider, "createSubmission", async () => ({
    externalClaimId: "MK-1",
    status: "SUBMITTED" as const,
  }));
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/send")({ params: { id: "1" } }, res);
  assert.equal(res.code, 409);
  assert.equal(remote.mock.callCount(), 0);
  assert.equal(history.mock.callCount(), 0);
});

for (const failure of ["unavailable", "wrong-member", "wrong-reference"]) {
  test(`assessment snapshot is not overwritten when the provider is ${failure}`, async (t) => {
    stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
      id: 1,
      externalClaimId: "42",
      member: { controllerId: "123456" },
    }));
    t.mock.method(claimsProvider, "details", async () => {
      if (failure === "unavailable") throw new Error("offline");
      return {
        id: failure === "wrong-reference" ? "other" : "42",
        staffId: failure === "wrong-member" ? "654321" : "123456",
        claimNumber: "MC-42",
        name: null,
        claimDate: null,
        amountPayable: "0",
        status: "Paid",
        rejectReason: null,
      };
    });
    stub(t, prisma.externalClaimSubmission, "update", async () =>
      assert.fail("must retain saved assessment and timestamp"),
    );
    const res = response();
    await routeHandler(claimsRouter, "/claimdetails/:externalId")(
      { params: { externalId: "42" } },
      res,
    );
    assert.equal(res.code, 502);
  });
}

test("review return records the decision atomically without sending a claim", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
    id: 1,
    claimType: "DEATH",
    memberId: 7,
    member: { fullName: "Test", districtId: 9 },
  }));
  stub(
    t,
    prisma.externalClaimSubmission,
    "updateMany",
    async (
      args: Prisma.ExternalClaimSubmissionUpdateManyArgs & {
        where: Prisma.ExternalClaimSubmissionWhereInput;
      },
    ) => {
      assert.equal(args.where.reviewedAt, null);
      assert.equal(args.where.deliveryState, "NOT_SENT");
      assert.equal(args.data.status, "RETURNED");
      return { count: 1 };
    },
  );
  stub(t, prisma.externalClaimSubmission, "findUniqueOrThrow", async () => ({
    id: 1,
    status: "RETURNED",
  }));
  stub(t, prisma.auditLog, "create", async () => ({}));
  const notification = stub(
    t,
    prisma.notification,
    "upsert",
    async (args: Prisma.NotificationUpsertArgs) => {
      assert.equal(args.create.memberId, 7);
      assert.equal(args.create.actionUrl, "/member/claims#claim-1");
      assert.match(args.create.message, /Replace document/);
      return {};
    },
  );
  const remote = t.mock.method(claimsProvider, "createSubmission", async () => ({
    externalClaimId: "MK-1",
    status: "SUBMITTED" as const,
  }));
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/review")(
    { params: { id: "1" }, body: { action: "RETURN", note: "Replace document" } },
    res,
  );
  assert.equal(res.code, 200);
  assert.equal(remote.mock.callCount(), 0);
  assert.equal(notification.mock.callCount(), 1);
});

test("a concurrent or repeated review cannot create another notification", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
    id: 1,
    memberId: 7,
    member: { fullName: "Test" },
  }));
  stub(t, prisma.externalClaimSubmission, "updateMany", async () => ({ count: 0 }));
  const write = stub(t, prisma.notification, "upsert", async () =>
    assert.fail("must not notify twice"),
  );
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/review")(
    { params: { id: "1" }, body: { action: "RETURN", note: "Fix report" } },
    res,
  );
  assert.equal(res.code, 409);
  assert.equal(write.mock.callCount(), 0);
});

test("a notification storage failure still returns a successful committed review", async (t) => {
  stub(t, prisma.externalClaimSubmission, "findFirst", async () => ({
    id: 1,
    memberId: 7,
    member: { fullName: "Test" },
  }));
  stub(t, prisma.externalClaimSubmission, "updateMany", async () => ({ count: 1 }));
  stub(t, prisma.externalClaimSubmission, "findUniqueOrThrow", async () => ({
    id: 1,
    status: "FAILED",
  }));
  stub(t, prisma.auditLog, "create", async () => ({}));
  stub(t, prisma.notification, "upsert", async () => {
    throw new Error("offline");
  });
  const res = response();
  await routeHandler(claimsRouter, "/submissions/:id/review")(
    { params: { id: "1" }, body: { action: "REJECT", note: "Invalid report" } },
    res,
  );
  assert.equal(res.code, 200);
  assert.equal((res.body as { data: { status: string } }).data.status, "FAILED");
});
