import { claimSubmissionFields } from "./claims.submission-fields.js";
import { z } from "zod";
import { claimSubmissionUnion } from "./claims.schemas.js";
export const querySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
  status: z
    .enum(["PENDING", "REDIRECT_READY", "SUBMITTED", "RETURNED", "FAILED", "SYNCHRONIZED"])
    .optional(),
  source: z.enum(["STAFF", "MEMBER_PORTAL"]).optional(),
  deliveryState: z.enum(["NOT_SENT", "SENDING", "ACCEPTED", "FAILED", "UNKNOWN"]).optional(),
  // Mirrors the four-condition check the frontend already uses to decide whether a
  // claim's review actions should show (Claims.tsx, ClaimDetail.tsx) -- lets the
  // Claim Approvals queue page ask for exactly that set server-side. A literal (not
  // z.coerce.boolean()) so "?awaitingReview=false" can't coerce to true.
  awaitingReview: z.literal("true").optional(),
});
export const idSchema = z.object({ id: z.coerce.number().int().positive() });
export const lookupSchema = z.object({
  // Not digits-only -- see member.schemas.ts's memberFields.controllerId (non-teaching staff IDs
  // are alphanumeric, same ID space as teaching staff's numeric Controller ID).
  staffId: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{4,20}$/, "Staff ID must be 4 to 20 letters/digits"),
});
export const estimateSchema = z.object({
  memberId: z.coerce.number().int().positive(),
  claimType: z.enum(["DEATH", "TOTAL_PERMANENT_DISABILITY", "CRITICAL_ILLNESS", "HOSPITALIZATION"]),
  claimantType: z.enum(["MEMBER", "SPOUSE"]),
});
export const submissionSchema = claimSubmissionUnion({
  ...claimSubmissionFields,
  memberId: z.coerce.number().int().positive(),
});
// Lets staff correct a claim stuck in NOT_SENT/FAILED/UNKNOWN before retrying delivery -- e.g. a
// claimant phone number or affected-person name that predates those fields becoming required.
// Deliberately narrower than submissionSchema: claimType, claimantType, claimantIdType,
// paymentMethod, and documentIds are not editable here (those are structural -- changing them is
// a different claim, not a correction), only the data actually sent to Claims Portal.
export const editSubmissionSchema = claimSubmissionUnion({
  claimantIdNumber: claimSubmissionFields.claimantIdNumber,
  claimantContact: claimSubmissionFields.claimantContact,
  paymentDetails: claimSubmissionFields.paymentDetails,
  notes: claimSubmissionFields.notes,
});
export const reviewSchema = z
  .object({
    action: z.enum(["APPROVE", "RETURN", "REJECT"]),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .refine((value) => value.action === "APPROVE" || Boolean(value.note), {
    message: "A review note is required",
    path: ["note"],
  });
export const sendSchema = z
  .object({
    historyChecked: z.literal(true).optional(),
    // Lets a staff member who has reviewed the Claims Portal history pick list (see
    // /possible-matches) and confirmed none of them is this claim proceed past the
    // likely-duplicate block -- always requires a written reason, kept in the audit log.
    confirmNoDuplicate: z.literal(true).optional(),
    note: z.string().trim().min(3).max(500).optional(),
  })
  .refine((value) => !value.confirmNoDuplicate || Boolean(value.note), {
    message: "A note is required to confirm this is not a duplicate",
    path: ["note"],
  });
export const linkExternalClaimSchema = z.object({
  externalClaimId: z.string().trim().min(1).max(200),
});
export const bulkSendSchema = z.object({
  claimIds: z
    .array(z.number().int().positive())
    .min(1)
    .max(100)
    .transform((ids) => [...new Set(ids)]),
});
