import assert from "node:assert/strict";
import test from "node:test";
import { MankradoClaimsProvider } from "./mankrado.provider.js";
import { ClaimsDeliveryError, type ClaimSubmissionInput } from "./claims.provider.js";
import {
  CLAIM_FILE_FIELDS,
  parseHistory,
  parseDetails,
  parseSubmission,
  submissionForm,
} from "./mankrado.contract.js";
import { validateClaimFile } from "./claims.documents.js";
import { hasRequiredDocuments } from "./claims.schemas.js";
import {
  deliverClaim,
  type ClaimDeliveryDependencies,
  type DeliveryClaim,
} from "./claims.delivery.js";

const input: ClaimSubmissionInput = {
  idempotencyKey: "staff:1:test",
  member: { id: 1, controllerId: "123456", fullName: "Test Member", phone: "0244000000" },
  claimType: "HOSPITALIZATION",
  claimantType: "MEMBER",
  claimantName: "Test Member",
  claimantIdType: "GHANA_CARD",
  claimantIdNumber: "TEST",
  claimantContact: { fullName: "Test Contact", primaryPhone: "0200000000" },
  claimDetails: {
    subjectName: "Test Subject",
    admissionDate: "2026-08-01T00:00:00.000Z",
    dischargeDate: "2026-08-12",
    hospitalName: "Test Hospital",
  },
  paymentMethod: "CHEQUE",
  paymentDetails: { payeeName: "Test Member" },
  administrator: "Test Admin",
  adminMobileNumber: "0277000000",
  documents: [
    {
      field: "hospital_med",
      name: "report.pdf",
      mimeType: "application/pdf",
      bytes: new TextEncoder().encode("%PDF-1.4 test"),
    },
  ],
};
const config = {
  enabled: true,
  mode: "API" as const,
  baseUrl: "https://example.test/gnatsupreme/",
  apiKey: "test-key",
};

test("multipart uses mapped fields, dates, actual file bytes, API key, and preserved base path", async () => {
  const provider = new MankradoClaimsProvider(config, async (url, options) => {
    assert.equal(String(url), "https://example.test/gnatsupreme/claim/submit");
    assert.equal(options?.method, "POST");
    assert.equal(new Headers(options?.headers).get("x-api-key"), "test-key");
    assert.equal(new Headers(options?.headers).has("content-type"), false);
    assert.equal(options?.redirect, "error");
    assert.ok(options?.signal);
    const form = options?.body as FormData;
    assert.equal(form.has("staff_id"), false);
    assert.equal(form.get("submissionReference"), input.idempotencyKey);
    assert.equal(form.get("contactName"), "Test Contact");
    assert.equal(form.get("primaryPhone"), "0200000000");
    assert.equal(form.get("mobileNumber"), "0244000000");
    assert.equal(form.get("staff"), "Test Member");
    assert.equal(form.get("memberName"), "Test Member");
    assert.equal(form.has("claimant"), false);
    assert.equal(form.get("administrator"), "Test Admin");
    assert.equal(form.get("adminMobileNumber"), "0277000000");
    assert.equal(form.get("payeeName"), "Test Member");
    assert.equal(form.get("admissionDate"), "2026-08-01");
    assert.equal(form.has("adminDate"), false);
    assert.equal(form.get("subjectName"), "Test Subject");
    assert.equal(form.has("affectedLive"), false);
    assert.equal(form.get("claimType"), "hospital");
    assert.equal(form.get("ghanaCardNumber"), "TEST");
    assert.equal(await (form.get("hospital_med") as File).text(), "%PDF-1.4 test");
    const wire = new Request(String(url), { method: "POST", body: form });
    assert.match(wire.headers.get("content-type")!, /multipart\/form-data; boundary=/);
    assert.match(await wire.text(), /filename="report.pdf"/);
    return Response.json({ status: "200", claimId: "MK-1" }, { status: 200 });
  });
  assert.equal((await provider.createSubmission(input)).externalClaimId, "MK-1");
});

test("DEATH/TPD send relationship as MEMBER/SPOUSE and subjectName as-is", () => {
  const death: ClaimSubmissionInput = {
    ...input,
    claimType: "DEATH",
    claimantType: "SPOUSE",
    claimDetails: {
      subjectName: "Test Subject",
      relationship: "Mother",
      dateOfEvent: "2026-08-01",
      cause: "Test cause",
    },
    documents: [],
  };
  const form = submissionForm(death);
  assert.equal(form.get("relationship"), "SPOUSE");
  assert.equal(form.get("relationshipDetail"), "Mother");
  assert.equal(form.get("subjectName"), "Test Subject");
  assert.equal(form.has("affectedLive"), false);
});

test("mobileNumber (Policy Holder Number) and administrator fields are always sent, blank when absent", () => {
  const noPhones: ClaimSubmissionInput = {
    ...input,
    member: { ...input.member, phone: null },
    administrator: null,
    adminMobileNumber: "",
  };
  assert.equal(submissionForm(noPhones).get("mobileNumber"), "");
  assert.equal(submissionForm(noPhones).get("administrator"), "");
  assert.equal(submissionForm(noPhones).get("adminMobileNumber"), "");
  assert.equal(submissionForm(input).get("mobileNumber"), "0244000000");
  assert.equal(submissionForm(input).get("administrator"), "Test Admin");
  assert.equal(submissionForm(input).get("adminMobileNumber"), "0277000000");
});

test("payeeName is always sent, blank when absent from paymentDetails entirely", () => {
  const noPayee: ClaimSubmissionInput = { ...input, paymentDetails: {} };
  assert.equal(submissionForm(noPayee).get("payeeName"), "");
  assert.equal(submissionForm(input).get("payeeName"), "Test Member");
});

test("benefit is sent for every claim type when an estimate exists, and omitted when there isn't one", () => {
  assert.equal(submissionForm({ ...input, benefit: "500.00" }).get("benefit"), "500.00");
  assert.equal(submissionForm({ ...input, benefit: null }).has("benefit"), false);
  assert.equal(submissionForm(input).has("benefit"), false);
  const death: ClaimSubmissionInput = {
    ...input,
    claimType: "DEATH",
    benefit: "1000.00",
    claimDetails: {
      subjectName: "Test Subject",
      relationship: "Self",
      dateOfEvent: "2026-08-01",
      cause: "Test cause",
    },
    documents: [],
  };
  assert.equal(submissionForm(death).get("benefit"), "1000.00");
});

test("CRITICAL_ILLNESS always sends illnessOther, blank or not, since append() would otherwise drop an empty value", () => {
  const ci: ClaimSubmissionInput = {
    ...input,
    claimType: "CRITICAL_ILLNESS",
    claimDetails: {
      subjectName: "Test Subject",
      diagnosisDate: "2026-08-01",
      diagnosingHospital: "Test Hospital",
      diagnosingPhysician: "Dr. Test",
      illness: "Cancer",
    },
    documents: [],
  };
  assert.equal(submissionForm(ci).get("illnessOther"), "");
  const other = {
    ...ci,
    claimDetails: { ...ci.claimDetails, illness: "Others", illnessOther: "Rare condition" },
  };
  assert.equal(submissionForm(other).get("illnessOther"), "Rare condition");
});

test("all agreed file mappings are present and death_doc remains reserved", () => {
  assert.deepEqual(
    Object.values(CLAIM_FILE_FIELDS).flatMap(Object.values).sort(),
    [
      "death_med",
      "death_cert",
      "death_police",
      "tpd_doc",
      "tpd_police",
      "ci_med",
      "ci_lab",
      "hospital_med",
    ].sort(),
  );
  assert.equal(submissionForm(input).has("documents"), false);
});

test("file types and exact 1 MB boundary", () => {
  for (const [name, mime] of [
    ["a.pdf", "application/pdf"],
    ["a.doc", "application/msword"],
    ["a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["a.JPG", "image/jpeg"],
  ]) {
    assert.doesNotThrow(() =>
      validateClaimFile({ originalName: name!, mimeType: mime!, sizeBytes: 1_000_000 }),
    );
  }
  for (const sizeBytes of [0, 1_000_001])
    assert.throws(() =>
      validateClaimFile({ originalName: "a.pdf", mimeType: "application/pdf", sizeBytes }),
    );
  assert.throws(() =>
    validateClaimFile({ originalName: "a.png", mimeType: "image/png", sizeBytes: 10 }),
  );
  assert.throws(() =>
    validateClaimFile({ originalName: "a.exe", mimeType: "application/pdf", sizeBytes: 10 }),
  );
  assert.equal(hasRequiredDocuments("HOSPITALIZATION", new Set()), false);
  assert.equal(hasRequiredDocuments("DEATH", new Set(["deathCertOrMortuary"])), true);
});

test("a Claims Portal validation rejection is a definite failure, not an unconfirmed one, and surfaces the real field errors", () => {
  assert.throws(
    () =>
      parseSubmission({
        errors: {
          errors: {
            affectedLive: "Affected live is required",
            mobileNumber: "Mobile number is required",
          },
          done: false,
        },
      }),
    (error: unknown) =>
      error instanceof ClaimsDeliveryError &&
      error.outcome === "FAILED" &&
      error.code === "VALIDATION_REJECTED" &&
      error.message.includes("Affected live is required") &&
      error.message.includes("Mobile number is required"),
  );
});

test("rejects missing/malformed status or claimId", () => {
  for (const body of [
    { status: "200" },
    { claimId: "MK-1" },
    { status: "500", claimId: "MK-1" },
    { status: "200", claimId: "" },
  ]) {
    assert.throws(
      () => parseSubmission(body),
      (error: unknown) => error instanceof ClaimsDeliveryError && error.outcome === "UNKNOWN",
    );
  }
});

test("a rejecting HTTP error status with a structured error list surfaces the real field messages", async () => {
  const provider = new MankradoClaimsProvider(
    config,
    async () =>
      new Response(
        JSON.stringify({
          status: 400,
          errors: ["Affected person is required", "Relation must be either a MEMBER OR SPOUSE"],
        }),
        { status: 400 },
      ),
  );
  await assert.rejects(
    provider.createSubmission(input),
    (error: unknown) =>
      error instanceof ClaimsDeliveryError &&
      error.outcome === "FAILED" &&
      error.message.includes("Affected person is required") &&
      error.message.includes("Relation must be either a MEMBER OR SPOUSE"),
  );
});

test("accepts claimNumber as well as claimId in the success envelope", () => {
  assert.equal(
    parseSubmission({ status: "200", claimNumber: "TP-1205-317206" }).externalClaimId,
    "TP-1205-317206",
  );
  assert.equal(parseSubmission({ status: 200, claimNumber: 42 }).externalClaimId, "42");
  assert.equal(parseSubmission({ status: "200", claimId: "MK-1" }).externalClaimId, "MK-1");
});

test("HTTP failures, timeouts and malformed responses never imply acceptance", async () => {
  for (const [status, outcome] of [
    [401, "UNKNOWN"],
    [422, "FAILED"],
    [500, "UNKNOWN"],
    [409, "UNKNOWN"],
  ] as const) {
    const provider = new MankradoClaimsProvider(
      config,
      async () => new Response("private provider error", { status }),
    );
    await assert.rejects(
      provider.createSubmission(input),
      (error: unknown) =>
        error instanceof ClaimsDeliveryError &&
        error.outcome === outcome &&
        !error.message.includes("private"),
    );
  }
  for (const transport of [
    async () => {
      throw new DOMException("timeout", "TimeoutError");
    },
    async () => new Response("not json"),
  ]) {
    await assert.rejects(
      new MankradoClaimsProvider(config, transport).createSubmission(input),
      (error: unknown) => error instanceof ClaimsDeliveryError && error.outcome === "UNKNOWN",
    );
  }
});

test("history and details use encoded path segments and normalize provider responses", async () => {
  const urls: string[] = [];
  const provider = new MankradoClaimsProvider(config, async (url) => {
    urls.push(String(url));
    return Response.json(
      urls.length === 1
        ? {
            status: "200",
            history: [
              {
                claimNumber: 1788876358,
                name: "Test Member",
                claimDate: "2026-09-08 00:00:00",
                amountPayable: "20,000.0",
                claimStatus: "Awaiting Approval",
                staff_id: "123456",
              },
            ],
          }
        : {
            status: "200",
            details: {
              claimNumber: "MC-1",
              name: "Test Member",
              claimDate: "2025-06-17 14:50:16.360",
              amountPayable: "8095.64",
              claimStatus: "ASSESSING",
              rejectReason: null,
            },
          },
    );
  });
  assert.equal((await provider.history("123456"))[0]?.staffId, "123456");
  assert.equal((await provider.details("MK/1")).status, "ASSESSING");
  assert.deepEqual(urls, [
    "https://example.test/gnatsupreme/claims/history/123456",
    "https://example.test/gnatsupreme/claimdetails/MK%2F1",
  ]);
});

test("disabled configuration sends no requests", async () => {
  let calls = 0;
  const provider = new MankradoClaimsProvider({ ...config, enabled: false }, async () => {
    calls++;
    return Response.json({});
  });
  await assert.rejects(provider.createSubmission(input));
  assert.equal(calls, 0);
});

function deliveryFixture(overrides: Partial<DeliveryClaim> = {}, fail = false) {
  const row: DeliveryClaim = {
    id: 1,
    idempotencyKey: input.idempotencyKey,
    member: input.member,
    submittedBy: { fullName: "Test Admin", phone: "0277000000" },
    claimType: "HOSPITALIZATION",
    claimantType: input.claimantType,
    claimantName: input.claimantName,
    claimantIdType: input.claimantIdType,
    claimantIdNumber: input.claimantIdNumber,
    claimantContact: { primaryPhone: "0200000000" },
    claimDetails: { hospitalName: "Test Hospital" },
    paymentMethod: input.paymentMethod,
    paymentDetails: { payeeName: "Test Member" },
    submittedById: 1,
    submittedByMemberId: null,
    externalClaimId: null,
    formUrl: null,
    deliveryStartedAt: null,
    externalStatus: null,
    externalAssessment: null,
    incidentDate: null,
    estimatedAmount: null,
    benefitAmountId: null,
    notes: null,
    errorCode: null,
    errorMessage: null,
    submittedAt: null,
    lastSyncedAt: null,
    reviewedById: null,
    reviewNote: null,
    reviewedAt: null,
    createdAt: new Date("2026-09-01"),
    updatedAt: new Date("2026-09-01"),
    memberId: 1,
    source: "STAFF",
    provider: "Claims System",
    status: "PENDING",
    deliveryState: "NOT_SENT",
    documentIds: [1],
    ...overrides,
  };
  let sends = 0;
  const dependencies: ClaimDeliveryDependencies = {
    db: {
      externalClaimSubmission: {
        updateMany: async ({ where, data }) => {
          const allowed = (where?.deliveryState as { in: string[] } | undefined)?.in ?? [];
          if (
            !allowed.includes(row.deliveryState) ||
            row.provider !== "Claims System" ||
            row.status !== "PENDING" ||
            (row.source === "MEMBER_PORTAL" && !row.reviewedAt)
          )
            return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
        findUniqueOrThrow: async () => ({ ...row }),
        update: async ({ data }) => {
          Object.assign(row, data);
          return row;
        },
      },
    },
    provider: {
      isConfigured: () => true,
      createSubmission: async () => {
        sends++;
        if (fail) throw new ClaimsDeliveryError("UNKNOWN", "TIMEOUT", "Unconfirmed");
        return { externalClaimId: "MK-1", status: "SUBMITTED" };
      },
    },
    documents: async () => input.documents,
  };
  return { row, dependencies, sends: () => sends };
}
test("atomic delivery prevents concurrent sends and persists confirmed acceptance", async () => {
  const fixture = deliveryFixture();
  await Promise.all([deliverClaim(1, fixture.dependencies), deliverClaim(1, fixture.dependencies)]);
  assert.equal(fixture.sends(), 1);
  assert.equal(fixture.row.deliveryState, "ACCEPTED");
  assert.equal(fixture.row.status, "SUBMITTED");
});
test("member claims require review and historical simulations are never sent", async () => {
  for (const overrides of [
    { source: "MEMBER_PORTAL" },
    { provider: "SIMULATION" },
  ] satisfies Partial<DeliveryClaim>[]) {
    const fixture = deliveryFixture(overrides);
    await deliverClaim(1, fixture.dependencies);
    assert.equal(fixture.sends(), 0);
  }
  const approved = deliveryFixture({ source: "MEMBER_PORTAL", reviewedAt: new Date() });
  await deliverClaim(1, approved.dependencies);
  assert.equal(approved.sends(), 1);
});
test("an uncertain (UNKNOWN) outcome preserves review state and can be retried", async () => {
  const fixture = deliveryFixture({}, true);
  await deliverClaim(1, fixture.dependencies);
  assert.equal(fixture.sends(), 1);
  assert.equal(fixture.row.deliveryState, "UNKNOWN");
  assert.equal(fixture.row.status, "PENDING");
  // An explicitly authorized retry can reach the provider again -- unlike
  // SENDING/ACCEPTED (see the earlier atomic-delivery test for those exclusions).
  await deliverClaim(1, fixture.dependencies, { allowUnknown: true });
  assert.equal(fixture.sends(), 2);
  assert.equal(fixture.row.deliveryState, "UNKNOWN");
  assert.equal(fixture.row.status, "PENDING");
});

test("confirmed claim details envelope retains payment, rejection, date and display reference", () => {
  const payload = {
    status: "200",
    details: {
      claimNumber: "MC-0617-254542",
      name: "Test Member",
      claimDate: "2025-06-17 14:50:16.360",
      amountPayable: "8095.64",
      claimStatus: "Completed",
      rejectReason: null,
    },
  };
  const result = parseDetails(payload, "42");
  assert.deepEqual(result, {
    id: "42",
    claimNumber: "MC-0617-254542",
    name: "Test Member",
    claimDate: "2025-06-17 14:50:16.360",
    amountPayable: "8095.64",
    status: "Completed",
    rejectReason: null,
  });
  assert.equal(
    parseDetails(
      {
        ...payload,
        details: { ...payload.details, amountPayable: "0", rejectReason: "Document missing" },
      },
      "42",
    ).amountPayable,
    "0",
  );
  assert.equal(
    parseDetails(
      {
        ...payload,
        details: { ...payload.details, amountPayable: null, name: null, claimDate: null },
      },
      "42",
    ).amountPayable,
    null,
  );
  assert.throws(() => parseDetails({ ...payload, status: "404" }, "42"));
  assert.throws(() =>
    parseDetails({ ...payload, details: { ...payload.details, amountPayable: "not money" } }, "42"),
  );
  assert.throws(() => parseDetails({ status: "200", details: null }, "42"));
});

test("history parses confirmed envelope and comma-formatted amounts without discarding repeated rows", () => {
  const item = {
    claimNumber: 1788876358,
    name: "Test Member",
    claimDate: "2026-09-08 00:00:00",
    amountPayable: "20,000.0",
    claimStatus: "Awaiting Approval",
  };
  const rows = parseHistory({ status: "200", history: [item, item] });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    id: "1788876358",
    claimNumber: "1788876358",
    name: "Test Member",
    claimDate: "2026-09-08 00:00:00",
    amountPayable: "20000.0",
    status: "Awaiting Approval",
    staffId: undefined,
  });
  assert.deepEqual(rows[0], rows[1]);
  assert.deepEqual(parseHistory({ status: "200", history: [] }), []);
  assert.equal(
    parseHistory({
      status: 200,
      history: [{ ...item, claimNumber: "MC-1", amountPayable: "0" }],
    })[0]?.amountPayable,
    "0",
  );
  assert.equal(
    parseHistory({
      status: "200",
      history: [{ ...item, name: null, claimDate: null, amountPayable: null }],
    })[0]?.amountPayable,
    null,
  );
  for (const amountPayable of ["20,00.0", "abc", "-20", "1,000,00"])
    assert.throws(() => parseHistory({ status: "200", history: [{ ...item, amountPayable }] }));
  assert.throws(() => parseHistory({ status: "404", history: [] }));
  assert.deepEqual(parseHistory({ status: 400, message: "Bad request. Unknown staffID" }), []);
  assert.deepEqual(parseHistory({ status: "400", message: "Bad Request. Unknown StaffID" }), []);
  assert.throws(() => parseHistory({ status: 400, message: "Bad request. Missing claimType" }));
  assert.throws(() =>
    parseHistory({ status: "200", history: [{ ...item, claimDate: "2026-02-31" }] }),
  );
});
