import assert from "node:assert/strict";
import test from "node:test";
import { createMemberSchema } from "./member.schemas.js";

const base = {
  controllerId: "123456",
  fullName: "Test Member",
  school: "Test School",
  beneficiaries: [],
};

test("without quickAdd, a TEACHING member still requires gender, district and a beneficiary", () => {
  const result = createMemberSchema.safeParse(base);
  assert.equal(result.success, false);
  const paths = result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
  assert.ok(paths.includes("gender"));
  assert.ok(paths.includes("districtId"));
  assert.ok(paths.includes("beneficiaries"));
});

test("quickAdd skips gender/district/beneficiary, accepting only Report-20-shaped fields", () => {
  const result = createMemberSchema.safeParse({ ...base, quickAdd: true });
  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(result.data.gender, undefined);
    assert.equal(result.data.districtId, undefined);
    assert.deepEqual(result.data.beneficiaries, []);
  }
});

test("quickAdd still accepts an optional districtId and ghanaCardId when available", () => {
  const result = createMemberSchema.safeParse({
    ...base,
    quickAdd: true,
    districtId: 9,
    ghanaCardId: "GHA-123456789-0",
  });
  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(result.data.districtId, 9);
    assert.equal(result.data.ghanaCardId, "GHA-123456789-0");
  }
});

test("quickAdd does not bypass the base field requirements (controllerId, fullName, school)", () => {
  const result = createMemberSchema.safeParse({ quickAdd: true, beneficiaries: [] });
  assert.equal(result.success, false);
});

test("beneficiaries defaults to [] when omitted entirely -- the frontend's quick-add form never sends it", () => {
  const { beneficiaries: _beneficiaries, ...withoutBeneficiaries } = base;
  const result = createMemberSchema.safeParse({ ...withoutBeneficiaries, quickAdd: true });
  assert.equal(result.success, true);
  if (result.success) assert.deepEqual(result.data.beneficiaries, []);
});
