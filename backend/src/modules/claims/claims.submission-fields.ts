import { z } from "zod";
export const claimSubmissionFields = {
  draftId: z.number().int().positive().optional(),
  draftRevision: z.number().int().positive().optional(),
  claimantType: z.enum(["MEMBER", "SPOUSE"]),
  claimantIdType: z.literal("GHANA_CARD"),
  claimantIdNumber: z.string().trim().min(3, "Enter the claimant ID number").max(80),
  claimantContact: z.object({
    fullName: z.string().trim().min(2).max(120),
    // Optional here -- a missing phone number must never block saving or submitting a claim
    // locally. Claims Portal does want one, but mankrado.contract.ts sends it as an empty
    // string rather than omitting the field, so an absent phone is Claims Portal's problem to
    // reject (with a clear message, surfaced to staff), not a local gate. When a value is
    // given it must still look like a real number (7-30 chars).
    primaryPhone: z
      .string()
      .trim()
      .max(30)
      .refine((value) => value === "" || value.length >= 7, "Enter a valid phone number")
      .optional(),
    additionalPhone: z.string().trim().max(30).optional(),
    email: z.string().trim().email("Enter a valid email address").or(z.literal("")).optional(),
    gpsAddress: z.string().trim().max(120).optional(),
    residentialAddress: z.string().trim().max(240).optional(),
    nationality: z.string().trim().min(2).max(80),
  }),
  paymentMethod: z.literal("CHEQUE"),
  paymentDetails: z.record(z.string(), z.string().trim().max(150)).default({}),
  documentIds: z.array(z.number().int().positive()).max(10).default([]),
  notes: z.string().trim().max(1000).optional(),
};
