import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Prisma } from "../../generated/prisma/client.js";
import type { AuthenticatedUser } from "../../middleware/authenticate.js";
import { prisma } from "../../lib/prisma.js";
import { routeHandler, stub } from "../../test/fixtures.js";
import { reportRouter } from "./report.routes.js";
import { registeredMemberBatch } from "./registration.report.js";

function response() {
  return {
    locals: {
      user: {
        id: 1,
        email: "admin@example.test",
        role: "DISTRICT_ADMIN",
        regionIds: [],
        districtIds: [9, 10],
      },
    },
    headers: new Map<string, string>(),
    content: "",
    ended: false,
    status(_code: number) {
      return this;
    },
    json(_body: unknown) {
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers.set(name, value);
    },
    write(content: string) {
      this.content += content;
      return true;
    },
    end() {
      this.ended = true;
    },
  };
}

function member(id: number, status = "ACTIVE") {
  return {
    id,
    controllerId: `TEST${id}`,
    fullName: `Test Member ${id}`,
    ghanaCardId: null,
    school: "Test School",
    status,
    report20Matched: true,
    createdAt: new Date("2026-10-01T00:00:00Z"),
    district: { name: "Test District", region: { name: "Test Region" } },
    spouse: null,
    _count: { beneficiaries: 2 },
  };
}

test("roster identifies self-sign-up from scoped completion events, independently of status or staff-issued passwords", async (t) => {
  const rows = [member(7), member(8), member(9, "REMOVED")];
  stub(
    t,
    prisma.member,
    "findMany",
    async (args: { where: unknown; select: Record<string, unknown> }) => {
      assert.deepEqual(args.where, { districtId: { in: [9, 10] } });
      assert.equal("passwordHash" in args.select, false);
      return rows;
    },
  );
  stub(t, prisma.auditLog, "groupBy", async (args: unknown) => {
    assert.deepEqual(args, {
      by: ["entityId"],
      where: {
        action: "MEMBER_ACCOUNT_SETUP",
        entityType: "MEMBER",
        entityId: { in: ["7", "8", "9"] },
      },
      _min: { createdAt: true },
    });
    // Member 8 has only a staff password reset, not a self-sign-up event.
    return [
      { entityId: "7", _min: { createdAt: new Date("2026-11-02T10:15:00Z") } },
      { entityId: "9", _min: { createdAt: new Date("2026-11-03T12:00:00Z") } },
    ];
  });
  const audit = stub(
    t,
    prisma.auditLog,
    "create",
    async (_args: { data: { action: string; afterData: unknown } }) => ({}),
  );
  const res = response();
  await routeHandler(reportRouter, "/membership.csv", "get")({ get: () => undefined }, res);
  const lines = res.content
    .replace(/^\uFEFF/, "")
    .trim()
    .split("\r\n");
  assert.equal(
    lines[0],
    "Controller ID,Full Name,Ghana Card ID,School,District,Region,Status,Report 20 Match,Spouse,Beneficiaries,Created,Portal Self-sign-up,Self-sign-up Completed On",
  );
  assert.match(lines[1]!, /ACTIVE,Matched,No,2,2026-10-01,Completed,2026-11-02$/);
  assert.match(lines[2]!, /ACTIVE,Matched,No,2,2026-10-01,No completion recorded,$/);
  assert.match(lines[3]!, /REMOVED,Matched,No,2,2026-10-01,Completed,2026-11-03$/);
  assert.equal(
    res.headers.get("Content-Disposition"),
    'attachment; filename="membership-roster.csv"',
  );
  assert.equal(audit.mock.callCount(), 1);
  assert.equal(res.ended, true);
});

test("empty roster exports its header without scanning audit history", async (t) => {
  stub(t, prisma.member, "findMany", async () => []);
  stub(t, prisma.auditLog, "groupBy", async () => assert.fail("no audit lookup for empty batch"));
  stub(t, prisma.auditLog, "create", async () => ({}));
  const res = response();
  await routeHandler(reportRouter, "/membership.csv", "get")({}, res);
  assert.equal(res.content.split("\r\n").filter(Boolean).length, 1);
  assert.equal(res.ended, true);
});

test("roster loads completion dates once per batch and retains cursor pagination", async (t) => {
  let batch = 0;
  stub(
    t,
    prisma.member,
    "findMany",
    async (args: { cursor?: unknown; skip?: number; take: number }) => {
      assert.equal(args.take, 1000);
      if (batch++ === 0) {
        assert.equal(args.cursor, undefined);
        return Array.from({ length: 1000 }, (_, index) => member(index + 1));
      }
      assert.deepEqual(args.cursor, { id: 1000 });
      assert.equal(args.skip, 1);
      return [member(1001)];
    },
  );
  const lookup = stub(
    t,
    prisma.auditLog,
    "groupBy",
    async (args: { where: { entityId: { in: string[] } } }) => {
      assert.equal(args.where.entityId.in.length, batch === 1 ? 1000 : 1);
      return batch === 2
        ? [{ entityId: "1001", _min: { createdAt: new Date("2026-12-02T00:00:00Z") } }]
        : [];
    },
  );
  stub(t, prisma.auditLog, "create", async () => ({}));
  const res = response();
  await routeHandler(reportRouter, "/membership.csv", "get")({}, res);
  assert.equal(lookup.mock.callCount(), 2);
  const lines = res.content.trim().split("\r\n");
  assert.equal(lines.length, 1002);
  assert.match(lines.at(-1)!, /^TEST1001,.*Completed,2026-12-02$/);
});

for (const [role, regionIds, districtIds, column] of [
  ["SUPER_ADMIN", [], [], "TRUE"],
  ["NATIONAL_ADMIN", [], [], "TRUE"],
  ["REGIONAL_ADMIN", [3, 4], [], "m.region_id"],
  ["DISTRICT_ADMIN", [], [9, 10], "m.district_id"],
  ["REGIONAL_ADMIN", [], [], "m.region_id"],
  ["DISTRICT_ADMIN", [], [], "m.district_id"],
  ["UNKNOWN", [], [], "m.district_id"],
] as const) {
  test(`registered report preserves ${role} scope (${regionIds.length}/${districtIds.length}) and selects only the earliest completion`, async (t) => {
    stub(t, prisma, "$queryRaw", async (query: Prisma.Sql) => {
      assert.match(query.sql, new RegExp(`WHERE ${column.replaceAll(".", "\\.")}`));
      const expected =
        column === "TRUE" ? [] : [column === "m.region_id" ? [...regionIds] : [...districtIds]];
      assert.deepEqual(query.values, ["MEMBER_ACCOUNT_SETUP", "MEMBER", ...expected, 1000]);
      assert.match(query.sql, /JOIN LATERAL/);
      assert.match(query.sql, /a\.entity_id = m\.id::text/);
      assert.match(query.sql, /ORDER BY a\.created_at ASC LIMIT 1/);
      assert.match(query.sql, /ORDER BY signup\.created_at DESC, m\.id DESC/);
      assert.match(query.sql, /COALESCE\(r\.name, dr\.name, 'Unassigned'\)/);
      assert.doesNotMatch(query.sql, /password_hash|m\.status|MEMBER_PASSWORD_RESET/);
      return [];
    });
    await registeredMemberBatch({
      role,
      regionIds: [...regionIds],
      districtIds: [...districtIds],
    } as AuthenticatedUser);
  });
}

test("registered members export produces the agreed CSV, safely escapes values and audits its row count", async (t) => {
  const rows = [
    {
      id: 105,
      fullName: "Sample Ama Mensah",
      controllerId: "SAMPLE-001",
      district: "Sample Central District",
      region: "Sample Greater Accra",
      completedAt: new Date("2026-12-02T09:00:00Z"),
    },
    {
      id: 104,
      fullName: "Sample Kofi Owusu",
      controllerId: "SAMPLE-002",
      district: "Sample North District",
      region: "Sample Ashanti",
      completedAt: new Date("2026-12-01T14:30:00Z"),
    },
    {
      id: 103,
      fullName: "Sample Abena Boateng",
      controllerId: "SAMPLE-003",
      district: "Unassigned",
      region: "Sample Eastern",
      completedAt: new Date("2026-11-30T10:00:00Z"),
    },
  ];
  stub(t, prisma, "$queryRaw", async () => rows);
  const audit = stub(
    t,
    prisma.auditLog,
    "create",
    async (_args: { data: { action: string; afterData: unknown } }) => ({}),
  );
  const res = response();
  await routeHandler(reportRouter, "/registered-members.csv", "get")({ get: () => undefined }, res);
  assert.equal(
    res.content,
    "\uFEFFMember Name,Staff ID,District,Region,Completed Date\r\nSample Ama Mensah,SAMPLE-001,Sample Central District,Sample Greater Accra,2026-12-02\r\nSample Kofi Owusu,SAMPLE-002,Sample North District,Sample Ashanti,2026-12-01\r\nSample Abena Boateng,SAMPLE-003,Unassigned,Sample Eastern,2026-11-30\r\n",
  );
  assert.equal(
    res.headers.get("Content-Disposition"),
    'attachment; filename="registered-members.csv"',
  );
  const auditData = audit.mock.calls[0]?.arguments[0] as {
    data: { action: string; afterData: unknown };
  };
  assert.equal(auditData.data.action, "REPORT_EXPORTED");
  assert.deepEqual(auditData.data.afterData, { filename: "registered-members.csv", rowCount: 3 });
  // Optional sample is generated by the real CSV handler, with fictional fixtures only.
  if (process.env.REPORT_SAMPLE_PATH) {
    await mkdir(dirname(process.env.REPORT_SAMPLE_PATH), { recursive: true });
    await writeFile(process.env.REPORT_SAMPLE_PATH, res.content, "utf8");
  }

  rows[0] = { ...rows[0]!, fullName: 'Sample, "Quoted"\nName', controllerId: "=FORMULA()" };
  const escaped = response();
  await routeHandler(reportRouter, "/registered-members.csv", "get")({}, escaped);
  assert.ok(escaped.content.includes('"Sample, ""Quoted""\nName",\'=FORMULA(),'));
  assert.equal(escaped.ended, true);
});

test("empty registered report returns headings and a zero-count export audit", async (t) => {
  stub(t, prisma, "$queryRaw", async () => []);
  const audit = stub(
    t,
    prisma.auditLog,
    "create",
    async (_args: { data: { action: string; afterData: unknown } }) => ({}),
  );
  const res = response();
  await routeHandler(reportRouter, "/registered-members.csv", "get")({}, res);
  assert.equal(res.content, "\uFEFFMember Name,Staff ID,District,Region,Completed Date\r\n");
  const data = audit.mock.calls[0]?.arguments[0] as { data: { afterData: unknown } };
  assert.deepEqual(data.data.afterData, { filename: "registered-members.csv", rowCount: 0 });
});

test("registered report streams all batches using completion timestamp and member ID as its cursor", async (t) => {
  const completedAt = new Date("2026-12-01T12:00:00Z");
  let calls = 0;
  stub(t, prisma, "$queryRaw", async (query: Prisma.Sql) => {
    if (calls++ === 0)
      return Array.from({ length: 1000 }, (_, index) => ({
        id: 2000 - index,
        fullName: "Sample Member",
        controllerId: `SAMPLE-${index}`,
        district: "Unassigned",
        region: "Unassigned",
        completedAt,
      }));
    assert.match(query.sql, /\(signup\.created_at, m\.id\) < \(\?, \?\)/);
    assert.deepEqual(query.values, [
      "MEMBER_ACCOUNT_SETUP",
      "MEMBER",
      [9, 10],
      completedAt,
      1001,
      1000,
    ]);
    return [
      {
        id: 1000,
        fullName: "Sample Final Member",
        controllerId: "SAMPLE-LAST",
        district: "Unassigned",
        region: "Unassigned",
        completedAt,
      },
    ];
  });
  stub(t, prisma.auditLog, "create", async () => ({}));
  const res = response();
  await routeHandler(reportRouter, "/registered-members.csv", "get")({}, res);
  assert.equal(calls, 2);
  assert.equal(res.content.trim().split("\r\n").length, 1002);
  assert.match(
    res.content,
    /Sample Final Member,SAMPLE-LAST,Unassigned,Unassigned,2026-12-01\r\n$/,
  );
});
