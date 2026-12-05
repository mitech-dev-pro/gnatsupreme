import { z } from "zod";
import {
  ClaimsDeliveryError,
  type ClaimSubmissionResult,
  type ExternalClaim,
  type ExternalClaimDetails,
} from "./claims.provider.js";
// Shared by history and details -- both come from the same Mankrado claim record, and a live
// sandbox response confirmed history's claimDate uses this same "date time" shape (not a bare
// ISO date), so treat them identically rather than letting the two schemas drift apart again.
const claimDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,7})?$/)
  .nullable();
// Validate grouping before removing commas so malformed amounts cannot silently change value.
// Confirmed from a live sandbox response: Mankrado sends a claim not yet assessed as ".00" --
// a decimal point with no leading digit -- so the integer part must be optional, not just the
// fractional part.
const payableSchema = z
  .union([
    z
      .string()
      .trim()
      .regex(/^(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?|\.\d+)$/)
      .transform((amount) => amount.replaceAll(",", "").replace(/^\./, "0.")),
    z.number().finite().nonnegative().transform(String),
  ])
  .nullable();
// Confirmed from a live rejection (2026-12-04): a validation failure on /claim/submit comes
// back as HTTP 200 with this shape, not an HTTP error -- {"errors":{"errors":{"mobileNumber":
// "Mobile number is required", ...},"done":false}}. Distinct from the success envelope below,
// so it must be checked first; this is a definite, non-retryable rejection (FAILED, not
// UNKNOWN), and its field messages are the actual reason, worth showing instead of the generic
// "could not be confirmed" message.
const validationRejectionSchema = z.object({
  errors: z.object({ errors: z.record(z.string(), z.string()), done: z.literal(false) }),
});

// Confirmed submission response from the live sandbox (2026-09-08 Postman test):
// {"status":"200","claimId":"316192"} -- no externalStatus/submittedAt are returned. A real TPD
// acceptance (2026-12-05) came back with the same envelope but "claimNumber" instead of
// "claimId" -- {"status":"200","claimNumber":"TP-1205-317206"} -- which this earlier schema
// didn't recognize, so a genuine acceptance was wrongly reported as UNKNOWN. Both keys are
// accepted now; whichever Mankrado actually sends is used.
const claimIdentifier = z
  .union([z.string().trim().min(1).max(200), z.number().int().positive()])
  .transform(String);
export function parseSubmission(value: unknown): ClaimSubmissionResult {
  const rejection = validationRejectionSchema.safeParse(value);
  if (rejection.success)
    throw new ClaimsDeliveryError(
      "FAILED",
      "VALIDATION_REJECTED",
      `Claims Portal rejected this claim: ${Object.values(rejection.data.errors.errors).join("; ")}`,
    );
  const result = z
    .object({
      status: z.union([z.literal("200"), z.literal(200)]),
      claimId: claimIdentifier.optional(),
      claimNumber: claimIdentifier.optional(),
    })
    .refine((envelope) => Boolean(envelope.claimId ?? envelope.claimNumber))
    .safeParse(value);
  if (!result.success)
    throw new ClaimsDeliveryError(
      "UNKNOWN",
      "INVALID_RESPONSE",
      "Claims Portal acceptance could not be confirmed. Check claim history before attempting another submission.",
    );
  return {
    externalClaimId: (result.data.claimId ?? result.data.claimNumber)!,
    status: "SUBMITTED",
  };
}
// Confirmed from a live request (2026-11-06): a staffId with no claims on file comes back as
// HTTP 200 with an in-band {"status":400,"message":"Bad request. Unknown staffID"} body, not an
// empty history array or an HTTP error. Without this, that normal "nothing to show" case fails
// the success schema below and surfaces as an opaque "Claims Portal unavailable" 502.
const unknownStaffIdSchema = z.object({
  status: z.union([z.literal("400"), z.literal(400)]),
  message: z.string().regex(/unknown staffid/i),
});
export function parseHistory(value: unknown): ExternalClaim[] {
  if (unknownStaffIdSchema.safeParse(value).success) return [];
  const { history } = z
    .object({
      status: z.union([z.literal("200"), z.literal(200)]),
      history: z.array(
        z.object({
          claimNumber: z
            .union([z.string().trim().min(1), z.number().int().safe().nonnegative()])
            .transform(String),
          name: z.string().nullable(),
          claimDate: claimDateSchema,
          amountPayable: payableSchema,
          claimStatus: z.string().trim().min(1),
          staff_id: z.string().optional(),
        }),
      ),
    })
    .parse(value);
  // Preserve repeated rows: a repeated claim number does not prove they are the same record.
  return history.map((item) => ({
    id: item.claimNumber,
    claimNumber: item.claimNumber,
    name: item.name,
    claimDate: item.claimDate,
    amountPayable: item.amountPayable,
    status: item.claimStatus,
    staffId: item.staff_id,
  }));
}
// Confirmed details envelope from Postman. The lookup ID and claimNumber are distinct:
// the provider may accept a numeric ID and return a human-readable MC reference.
export function parseDetails(value: unknown, requestedId: string): ExternalClaimDetails {
  const { details } = z
    .object({
      status: z.union([z.literal("200"), z.literal(200)]),
      details: z.object({
        claimNumber: z.string().trim().min(1),
        name: z.string().nullable(),
        claimDate: claimDateSchema,
        amountPayable: payableSchema,
        claimStatus: z.string().trim().min(1),
        rejectReason: z.string().nullable(),
      }),
    })
    .parse(value);
  return {
    id: requestedId,
    claimNumber: details.claimNumber,
    name: details.name,
    claimDate: details.claimDate,
    amountPayable: details.amountPayable,
    status: details.claimStatus,
    rejectReason: details.rejectReason,
  };
}
