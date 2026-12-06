import type { ClaimSubmissionInput } from "./claims.provider.js";
export { parseSubmission, parseHistory, parseDetails } from "./mankrado.responses.js";

// Provisional contract: keep provider field names and response parsing here.
export const CLAIM_FILE_FIELDS: Record<string, Record<string, string>> = {
  DEATH: {
    medicalCertOrDoctorReport: "death_med",
    deathCertOrMortuary: "death_cert",
    policeReport: "death_police",
  },
  TOTAL_PERMANENT_DISABILITY: { doctorReport: "tpd_doc", policeReport: "tpd_police" },
  CRITICAL_ILLNESS: { medicalReport: "ci_med", labResults: "ci_lab" },
  HOSPITALIZATION: { dischargeSummaryOrBill: "hospital_med" },
};
// Confirmed with Mankrado: our internal claimType enum is not sent as-is -- these short
// values are what their API expects for claim_type.
export const CLAIM_TYPE_VALUES: Record<string, string> = {
  DEATH: "death",
  TOTAL_PERMANENT_DISABILITY: "tpd",
  CRITICAL_ILLNESS: "ci",
  HOSPITALIZATION: "hospital",
};
// death_doc is reserved until its meaning is confirmed.
export const CLAIM_MAX_FILE_BYTES = 1_000_000;
export const CLAIM_MIME_EXTENSIONS: Record<string, string[]> = {
  "application/pdf": [".pdf"],
  "image/jpeg": [".jpg", ".jpeg"],
  "application/msword": [".doc"],
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
};
export function submissionForm(input: ClaimSubmissionInput) {
  const form = new FormData();
  const append = (key: string, value: unknown) => {
    if (value === undefined || value === null || value === "") return;
    const text = value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
    // Every confirmed date-carrying key either starts with "date" (dateOfEvent) or ends
    // with "Date" (dischargeDate, diagnosisDate, admissionDate) -- controlled, known key set.
    form.append(key, /^date|Date$/.test(key) ? text.slice(0, 10) : text);
  };
  const fields = {
    claimType: CLAIM_TYPE_VALUES[input.claimType] ?? input.claimType,
    staffId: input.member.controllerId,
    claimantIdType: input.claimantIdType,
    ghanaCardNumber: input.claimantIdNumber,
    paymentMethod: input.paymentMethod,
    // Shared across every claim type (the estimated benefit amount, not a per-type claimDetails
    // field) -- see ClaimSubmissionInput.benefit.
    benefit: input.benefit,
    // Extras kept alongside the confirmed fields; see comment above.
    submissionReference: input.idempotencyKey,
    // Confirmed key per Mankrado documentation: "staff" (displayed as "Policy Holder").
    staff: input.member.fullName,
    claimantType: input.claimantType,
    // TEMPORARILY DISABLED (2026-12-06): isolating exactly the field set from a known-good
    // Postman test to debug the "Staff name is required" error -- memberName, notes and
    // administrator/adminMobileNumber were not part of that test. Restore once confirmed safe
    // to send alongside the rest: memberName: input.member.fullName, notes: input.notes,
    // administrator: input.administrator.
  };
  Object.entries(fields).forEach(([key, value]) => append(key, value));
  // Confirmed via live testing (2026-12-06): Claims Portal displays this as "Policy Holder
  // Number" -- the member's own phone, not the claimant/contact phone.
  form.append("mobileNumber", input.member.phone ?? "");
  // adminMobileNumber TEMPORARILY DISABLED -- see comment above.
  Object.entries(input.claimantContact)
    // primaryPhone TEMPORARILY DISABLED (2026-12-06) -- not part of the known-good test; see
    // comment above.
    .filter(([key]) => key !== "primaryPhone")
    .forEach(([key, value]) => append(key === "fullName" ? "contactName" : key, value));
  const isDeathOrTpd =
    input.claimType === "DEATH" || input.claimType === "TOTAL_PERMANENT_DISABILITY";
  const isCriticalIllness = input.claimType === "CRITICAL_ILLNESS";
  Object.entries(input.claimDetails).forEach(([key, value]) => {
    if (isDeathOrTpd && key === "relationship") {
      append("relationship", input.claimantType);
      // relationshipDetail TEMPORARILY DISABLED -- see comment above.
      return;
    }
    // illnessOther is handled separately below -- Claims Portal requires it present on every
    // CRITICAL_ILLNESS submission, even blank (when illness isn't "Others"), and append()'s
    // generic empty-value skip would otherwise drop it.
    if (isCriticalIllness && key === "illnessOther") return;
    append(key, value);
  });
  if (isCriticalIllness)
    form.append(
      "illnessOther",
      typeof input.claimDetails.illnessOther === "string" ? input.claimDetails.illnessOther : "",
    );
  // Confirmed 2026-12-06: Mankrado requires payeeName present on every submission, even blank --
  // the frontend's own payee-name input is currently disabled, so this key is otherwise always
  // missing entirely (not just blank), which Mankrado's validator appears to misreport as an
  // unrelated "Staff name is required" error rather than a payeeName error.
  form.append(
    "payeeName",
    typeof input.paymentDetails.payeeName === "string" ? input.paymentDetails.payeeName : "",
  );
  Object.entries(input.paymentDetails)
    .filter(([key]) => key !== "payeeName")
    .forEach(([key, value]) => append(key, value));
  input.documents.forEach((doc) =>
    form.append(doc.field, new Blob([doc.bytes], { type: doc.mimeType }), doc.name),
  );
  return form;
}
