import { createClaimDraftRouter, commitClaimDraft } from "./claims.drafts.js";
import {
  activeBenefit,
  BENEFIT_NOT_CONFIGURED_MESSAGE,
  linkedClaimConflict,
  resolveSpouseLinkedMemberId,
  uploadedSlotKeys,
} from "./claims.service.js";
import { Router } from "express";
import { notifyClaimReview } from "./claims.notifications.js";
import { refreshClaimAssessment } from "./claims.assessment.js";
import { z } from "zod";
import {
  querySchema,
  idSchema,
  lookupSchema,
  estimateSchema,
  submissionSchema,
  editSubmissionSchema,
  reviewSchema,
  sendSchema,
  linkExternalClaimSchema,
  bulkSendSchema,
} from "./claims.http-schemas.js";

import { prisma } from "../../lib/prisma.js";
import { cachedCount } from "../../lib/cached-count.js";
import { authenticate, type AuthenticatedUser } from "../../middleware/authenticate.js";
import { memberScope } from "../members/member.access.js";
import { ClaimDocumentError, loadClaimDocuments } from "./claims.documents.js";
import { deliverClaim, expireStaleDeliveries } from "./claims.delivery.js";
import { ClaimsProviderUnavailableError } from "./claims.provider.js";
import { claimsProvider } from "./mankrado.provider.js";
import { recordAudit } from "../audit/audit.service.js";
import { getCurrentBenefitPlan } from "../benefits/benefit.service.js";
import {
  dateOfEventFromClaimDetails,
  hasRequiredDocuments,
  HOSPITALIZATION_MINIMUM_NIGHTS,
  nightsBetween,
} from "./claims.schemas.js";

export const claimsRouter = Router();

// Mirrors the vocabulary frontend/src/lib/claimStatus.ts already treats as a dead-end status --
// a history entry matching this was rejected/cancelled/failed, so it can never be the live
// duplicate an UNKNOWN-state retry needs to worry about.
const INACTIVE_HISTORY_STATUS = /reject|declin|denied|fail|cancel|void/i;

function namesLikelyMatch(a: string, b: string) {
  const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
  const left = normalize(a);
  const right = normalize(b);
  if (!left || !right) return false;
  return left === right || left.includes(right) || right.includes(left);
}

const claimMemberInclude = {
  district: { select: { id: true, name: true, region: { select: { id: true, name: true } } } },
  spouse: { select: { id: true, fullName: true, ghanaCardId: true } },
  beneficiaries: { select: { id: true, fullName: true, relationship: true, dateOfBirth: true } },
} as const;

const submissionSelect = {
  id: true,
  externalClaimId: true,
  provider: true,
  deliveryState: true,
  externalStatus: true,
  status: true,
  source: true,
  claimType: true,
  claimantName: true,
  estimatedAmount: true,
  errorMessage: true,
  reviewNote: true,
  reviewedAt: true,
  submittedAt: true,
  lastSyncedAt: true,
  createdAt: true,
  member: { select: { id: true, controllerId: true, fullName: true } },
  submittedBy: { select: { id: true, fullName: true } },
  submittedByMember: { select: { id: true, controllerId: true, fullName: true } },
  reviewedBy: { select: { id: true, fullName: true } },
} as const;

claimsRouter.use(authenticate);
claimsRouter.use("/drafts", createClaimDraftRouter("staff"));

claimsRouter.get("/provider", (_request, response) => {
  response.json({
    success: true,
    data: {
      provider: claimsProvider.name,
      mode: claimsProvider.mode,
      configured: claimsProvider.isConfigured(),
      submissionsEnabled: claimsProvider.isConfigured(),
      simulation: false,
    },
  });
});

claimsRouter.get("/illnesses", async (_request, response) => {
  const plan = await getCurrentBenefitPlan();
  const benefit = plan?.benefits.find((item) => item.type === "CRITICAL_ILLNESS" && item.enabled);
  response.json({ success: true, data: { illnesses: benefit?.namedConditions ?? [] } });
});

claimsRouter.get("/member-lookup", async (request, response) => {
  const parsed = lookupSchema.safeParse(request.query);
  if (!parsed.success) {
    response.status(400).json({ success: false, message: "Enter a valid Staff ID" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const member = await prisma.member.findFirst({
    // Staff IDs are numeric and normalized by validation, so exact equality can use
    // the existing unique B-tree index instead of an ILIKE scan.
    where: { controllerId: parsed.data.staffId, ...memberScope(user) },
    select: {
      id: true,
      controllerId: true,
      fullName: true,
      phone: true,
      email: true,
      ghanaCardId: true,
      school: true,
      status: true,
      ...claimMemberInclude,
    },
  });
  if (!member) {
    response
      .status(404)
      .json({ success: false, message: "No accessible member matches that Staff ID" });
    return;
  }
  response.json({ success: true, data: member });
});

claimsRouter.get("/estimate", async (request, response) => {
  const parsed = estimateSchema.safeParse(request.query);
  if (!parsed.success) {
    response
      .status(400)
      .json({ success: false, message: "Choose a claim type and covered person" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const member = await prisma.member.findFirst({
    where: { id: parsed.data.memberId, ...memberScope(user) },
    select: { id: true, spouse: { select: { id: true, ghanaCardId: true, linkedMemberId: true } } },
  });
  if (!member || (parsed.data.claimantType === "SPOUSE" && !member.spouse)) {
    response.status(404).json({ success: false, message: "Covered person not found" });
    return;
  }
  const linkedMemberId =
    parsed.data.claimantType === "SPOUSE" ? await resolveSpouseLinkedMemberId(member.spouse) : null;
  const estimate = await activeBenefit(
    parsed.data.claimType,
    parsed.data.claimantType,
    linkedMemberId,
  );
  response.json({
    success: true,
    data: {
      amount: estimate.amount?.toString() ?? null,
      effectiveFrom: estimate.plan?.effectiveFrom ?? null,
      note: estimate.benefit?.note ?? null,
      available: Boolean(estimate.amount),
    },
  });
});

claimsRouter.post("/submissions", async (request, response) => {
  const parsed = submissionSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      success: false,
      message: "Review the claim details",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const member = await prisma.member.findFirst({
    where: { id: parsed.data.memberId, ...memberScope(user) },
    select: {
      id: true,
      controllerId: true,
      fullName: true,
      districtId: true,
      ghanaCardId: true,
      district: { select: { regionId: true } },
      spouse: { select: { id: true, fullName: true, ghanaCardId: true, linkedMemberId: true } },
    },
  });
  if (!member || (parsed.data.claimantType === "SPOUSE" && !member.spouse)) {
    response
      .status(404)
      .json({ success: false, message: "Member or covered person was not found" });
    return;
  }
  const linkedMemberId =
    parsed.data.claimantType === "SPOUSE" ? await resolveSpouseLinkedMemberId(member.spouse) : null;
  if (
    await linkedClaimConflict(
      parsed.data.claimType,
      parsed.data.claimantType,
      member,
      linkedMemberId,
    )
  ) {
    response.status(409).json({
      success: false,
      message:
        "A claim already exists for this benefit type under the linked membership. This needs staff reconciliation before a second claim for the same event can be filed.",
    });
    return;
  }
  // Payee name and claimant phone are optional at submission -- they can be filled in later,
  // before the claim is paid -- so nothing here blocks a claim that omits them.

  if (parsed.data.claimType === "HOSPITALIZATION") {
    const nights = nightsBetween(
      parsed.data.claimDetails.admissionDate,
      parsed.data.claimDetails.dischargeDate,
    );
    if (nights < HOSPITALIZATION_MINIMUM_NIGHTS) {
      response.status(400).json({
        success: false,
        message:
          "This admission does not meet the minimum 10-night eligibility requirement for the hospitalization benefit.",
      });
      return;
    }
  }

  const uniqueDocumentIds = [...new Set(parsed.data.documentIds)];
  const slotKeys = await uploadedSlotKeys(uniqueDocumentIds, member.id);
  if (slotKeys === null) {
    response
      .status(400)
      .json({ success: false, message: "One or more claim documents are invalid" });
    return;
  }
  if (!hasRequiredDocuments(parsed.data.claimType, slotKeys)) {
    response.status(400).json({
      success: false,
      message: "Attach the required documents for this claim type before submitting.",
    });
    return;
  }

  const estimate = await activeBenefit(
    parsed.data.claimType,
    parsed.data.claimantType,
    linkedMemberId,
  );
  // /estimate already surfaces this as an informational `available: false` flag -- enforce it
  // here too, or a claim type with no seeded benefit (or one an admin disabled) still gets
  // filed and sent to Claims Portal with a null estimatedAmount.
  if (estimate.amount == null) {
    response.status(409).json({ success: false, message: BENEFIT_NOT_CONFIGURED_MESSAGE });
    return;
  }
  try {
    await loadClaimDocuments(parsed.data.claimType, uniqueDocumentIds, member.id);
  } catch (error) {
    if (!(error instanceof ClaimDocumentError)) throw error;
    response.status(400).json({ success: false, message: error.message });
    return;
  }
  const token = z.string().uuid().safeParse(request.get("Idempotency-Key"));
  if (!token.success) {
    response
      .status(400)
      .json({ success: false, message: "Provide a UUID Idempotency-Key header." });
    return;
  }
  const idempotencyKey = `staff:${user.id}:${token.data}`;
  const claimDetails =
    parsed.data.claimType === "HOSPITALIZATION"
      ? {
          ...parsed.data.claimDetails,
          nights: nightsBetween(
            parsed.data.claimDetails.admissionDate,
            parsed.data.claimDetails.dischargeDate,
          ),
        }
      : parsed.data.claimDetails;
  const claim = await commitClaimDraft(parsed.data, { user }, member.id, (transaction, draftKey) =>
    transaction.externalClaimSubmission.upsert({
      where: { idempotencyKey: draftKey ?? idempotencyKey },
      update: {},
      create: {
        memberId: member.id,
        submittedById: user.id,
        source: "STAFF",
        provider: "Claims System",
        idempotencyKey: draftKey ?? idempotencyKey,
        status: "PENDING",
        claimType: parsed.data.claimType,
        claimantType: parsed.data.claimantType,
        claimantName:
          parsed.data.claimantType === "SPOUSE" ? member.spouse?.fullName : member.fullName,
        claimantIdType: parsed.data.claimantIdType,
        claimantIdNumber: parsed.data.claimantIdNumber,
        claimantContact: parsed.data.claimantContact,
        incidentDate: dateOfEventFromClaimDetails(parsed.data.claimType, claimDetails),
        claimDetails,
        estimatedAmount: estimate.amount ?? null,
        benefitAmountId: estimate.benefit?.id ?? null,
        paymentMethod: parsed.data.paymentMethod,
        paymentDetails: parsed.data.paymentDetails,
        documentIds: uniqueDocumentIds,
        notes: parsed.data.notes || null,
      },
    }),
  );
  if (claim.memberId !== member.id) {
    response
      .status(409)
      .json({ success: false, message: "This submission key belongs to another claim." });
    return;
  }
  // Claims Portal being unconfigured (e.g. MANKRADO_ENABLED=false) must never block saving the
  // claim itself -- it just means there's nothing to send to yet. The claim is kept with its
  // default deliveryState: "NOT_SENT", exactly the state /submissions/:id/send already knows how
  // to pick up and retry once the provider is configured, same as a claim that was accepted here
  // but failed delivery after the fact.
  const delivered = claimsProvider.isConfigured() ? await deliverClaim(claim.id) : claim;
  await recordAudit({
    request,
    actor: user,
    action: "CLAIM_DELIVERY_RECORDED",
    entityType: "EXTERNAL_CLAIM_SUBMISSION",
    entityId: claim.id,
    description: claimsProvider.isConfigured()
      ? "Recorded Claims Portal claim delivery outcome"
      : "Saved claim locally; Claims Portal is not configured, delivery is pending",
    afterData: { deliveryState: delivered.deliveryState },
    regionId: member.district?.regionId,
    districtId: member.districtId,
  });
  response
    .status(delivered.deliveryState === "ACCEPTED" ? 201 : 202)
    .json({ success: true, data: delivered });
});

claimsRouter.patch("/submissions/:id", async (request, response) => {
  const params = idSchema.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ success: false, message: "Invalid claim ID" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const existing = await prisma.externalClaimSubmission.findFirst({
    where: {
      id: params.data.id,
      provider: "Claims System",
      status: "PENDING",
      deliveryState: { in: ["NOT_SENT", "FAILED", "UNKNOWN"] },
      member: { is: memberScope(user) },
      OR: [{ source: "STAFF" }, { source: "MEMBER_PORTAL", reviewedAt: { not: null } }],
    },
    select: {
      id: true,
      claimType: true,
      memberId: true,
      claimantIdNumber: true,
      claimantContact: true,
      claimDetails: true,
      paymentDetails: true,
      notes: true,
      member: {
        select: { fullName: true, districtId: true, district: { select: { regionId: true } } },
      },
    },
  });
  if (!existing) {
    response.status(409).json({
      success: false,
      message: "This claim cannot be edited right now. Refresh its status.",
    });
    return;
  }
  const parsed = editSubmissionSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      success: false,
      message: "Review the claim details",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
    return;
  }
  if (parsed.data.claimType !== existing.claimType) {
    response.status(400).json({ success: false, message: "Claim type cannot be changed." });
    return;
  }
  if (parsed.data.claimType === "HOSPITALIZATION") {
    const nights = nightsBetween(
      parsed.data.claimDetails.admissionDate,
      parsed.data.claimDetails.dischargeDate,
    );
    if (nights < HOSPITALIZATION_MINIMUM_NIGHTS) {
      response.status(400).json({
        success: false,
        message:
          "This admission does not meet the minimum 10-night eligibility requirement for the hospitalization benefit.",
      });
      return;
    }
  }
  const claimDetails =
    parsed.data.claimType === "HOSPITALIZATION"
      ? {
          ...parsed.data.claimDetails,
          nights: nightsBetween(
            parsed.data.claimDetails.admissionDate,
            parsed.data.claimDetails.dischargeDate,
          ),
        }
      : parsed.data.claimDetails;
  const updated = await prisma.externalClaimSubmission.update({
    where: { id: existing.id },
    data: {
      claimantIdNumber: parsed.data.claimantIdNumber,
      claimantContact: parsed.data.claimantContact,
      incidentDate: dateOfEventFromClaimDetails(parsed.data.claimType, claimDetails),
      claimDetails,
      paymentDetails: parsed.data.paymentDetails,
      notes: parsed.data.notes || null,
    },
    select: submissionSelect,
  });
  await recordAudit({
    request,
    actor: user,
    action: "CLAIM_DETAILS_EDITED",
    entityType: "EXTERNAL_CLAIM_SUBMISSION",
    entityId: existing.id,
    description: `Edited claim details for ${existing.member.fullName} before retrying delivery`,
    beforeData: {
      claimantIdNumber: existing.claimantIdNumber,
      claimantContact: existing.claimantContact,
      claimDetails: existing.claimDetails,
      paymentDetails: existing.paymentDetails,
      notes: existing.notes,
    },
    afterData: {
      claimantIdNumber: parsed.data.claimantIdNumber,
      claimantContact: parsed.data.claimantContact,
      claimDetails,
      paymentDetails: parsed.data.paymentDetails,
      notes: parsed.data.notes || null,
    },
    regionId: existing.member.district?.regionId,
    districtId: existing.member.districtId,
  });
  response.json({ success: true, data: updated });
});

claimsRouter.patch("/submissions/:id/review", async (request, response) => {
  const params = idSchema.safeParse(request.params);
  const body = reviewSchema.safeParse(request.body);
  if (!params.success || !body.success) {
    response.status(400).json({ success: false, message: "Invalid review request" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const claim = await prisma.externalClaimSubmission.findFirst({
    where: {
      id: params.data.id,
      source: "MEMBER_PORTAL",
      status: "PENDING",
      member: { is: memberScope(user) },
    },
    select: {
      id: true,
      claimType: true,
      memberId: true,
      member: {
        select: { fullName: true, districtId: true, district: { select: { regionId: true } } },
      },
    },
  });
  if (!claim) {
    response
      .status(404)
      .json({ success: false, message: "No pending member claim matches that ID" });
    return;
  }

  const { action, note } = body.data;
  const reviewedAt = new Date();
  if (action === "APPROVE") {
    const record = await prisma.externalClaimSubmission.findUniqueOrThrow({
      where: { id: claim.id },
    });
    if (record.provider !== "Claims System") {
      response.status(409).json({
        success: false,
        message: "Historical simulated claims cannot be sent to Claims Portal. File a new claim.",
      });
      return;
    }
    if (!claimsProvider.isConfigured()) {
      response
        .status(503)
        .json({ success: false, message: "Claims Portal submissions are not configured." });
      return;
    }
    try {
      await loadClaimDocuments(
        record.claimType!,
        record.documentIds,
        record.memberId,
        record.submittedByMemberId ?? undefined,
      );
    } catch (error) {
      if (!(error instanceof ClaimDocumentError)) throw error;
      response.status(400).json({ success: false, message: error.message });
      return;
    }
  }
  const changed = await prisma.externalClaimSubmission.updateMany({
    where: { id: claim.id, status: "PENDING", reviewedAt: null, deliveryState: "NOT_SENT" },
    data: {
      status: action === "RETURN" ? "RETURNED" : action === "REJECT" ? "FAILED" : "PENDING",
      reviewedById: user.id,
      reviewNote: note ?? null,
      reviewedAt,
      errorMessage: action === "REJECT" ? note : null,
    },
  });
  if (!changed.count) {
    response.status(409).json({
      success: false,
      message: "This claim has already been reviewed. Refresh to see its status.",
    });
    return;
  }
  if (action === "APPROVE") await deliverClaim(claim.id);
  const updated = await prisma.externalClaimSubmission.findUniqueOrThrow({
    where: { id: claim.id },
    select: submissionSelect,
  });
  await recordAudit({
    request,
    actor: user,
    action: { APPROVE: "CLAIM_APPROVED", RETURN: "CLAIM_RETURNED", REJECT: "CLAIM_REJECTED" }[
      action
    ],
    entityType: "EXTERNAL_CLAIM_SUBMISSION",
    entityId: claim.id,
    description: `${action === "APPROVE" ? "Approved" : action === "RETURN" ? "Returned" : "Rejected"} a member-submitted ${claim.claimType?.toLowerCase().replaceAll("_", " ")} claim for ${claim.member.fullName}`,
    afterData: { action, note: note ?? null },
    regionId: claim.member.district?.regionId,
    districtId: claim.member.districtId,
  });
  await notifyClaimReview({
    claimId: claim.id,
    memberId: claim.memberId,
    action,
    reviewedAt,
    note,
    deliveryState: updated.deliveryState,
  });
  response.json({ success: true, data: updated });
});

claimsRouter.get("/submissions/:id/possible-matches", async (request, response) => {
  const params = idSchema.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ success: false, message: "Invalid claim ID" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const claim = await prisma.externalClaimSubmission.findFirst({
    where: {
      id: params.data.id,
      provider: "Claims System",
      member: { is: memberScope(user) },
    },
    select: {
      id: true,
      memberId: true,
      claimantName: true,
      member: { select: { controllerId: true } },
    },
  });
  if (!claim) {
    response.status(404).json({ success: false, message: "Claim not found" });
    return;
  }
  let history: Awaited<ReturnType<typeof claimsProvider.history>>;
  try {
    history = await claimsProvider.history(claim.member.controllerId);
  } catch {
    response.status(503).json({
      success: false,
      message: "Claims Portal history is unavailable.",
    });
    return;
  }
  // A Claims Portal number already attached to one of this member's own claims is spoken for --
  // offering it here would let staff double-link the same external claim to two local rows.
  const linked = await prisma.externalClaimSubmission.findMany({
    where: {
      memberId: claim.memberId,
      externalClaimId: { in: history.map((item) => item.id) },
    },
    select: { externalClaimId: true },
  });
  const linkedClaimNumbers = new Set(linked.map((item) => item.externalClaimId));
  response.json({
    success: true,
    data: history.map((item) => ({
      ...item,
      alreadyLinked: linkedClaimNumbers.has(item.id),
      likelyMatch: claim.claimantName
        ? namesLikelyMatch(item.name ?? "", claim.claimantName)
        : false,
    })),
  });
});

claimsRouter.post("/submissions/:id/link", async (request, response) => {
  const params = idSchema.safeParse(request.params);
  const body = linkExternalClaimSchema.safeParse(request.body);
  if (!params.success || !body.success) {
    response.status(400).json({ success: false, message: "Invalid request" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const claim = await prisma.externalClaimSubmission.findFirst({
    where: {
      id: params.data.id,
      provider: "Claims System",
      deliveryState: "UNKNOWN",
      externalClaimId: null,
      member: { is: memberScope(user) },
    },
    select: {
      id: true,
      memberId: true,
      member: {
        select: { fullName: true, districtId: true, district: { select: { regionId: true } } },
      },
    },
  });
  if (!claim) {
    response.status(409).json({
      success: false,
      message:
        "This claim cannot be linked -- it may already be linked, resolved, or not awaiting confirmation.",
    });
    return;
  }
  // Only one local claim may ever point at a given Claims Portal claim -- otherwise two of our
  // rows could both claim the same external acceptance.
  const alreadyUsed = await prisma.externalClaimSubmission.findFirst({
    where: { externalClaimId: body.data.externalClaimId },
    select: { id: true },
  });
  if (alreadyUsed) {
    response.status(409).json({
      success: false,
      message: `Claims Portal claim ${body.data.externalClaimId} is already linked to claim #${alreadyUsed.id}.`,
    });
    return;
  }
  const updated = await prisma.externalClaimSubmission.update({
    where: { id: claim.id },
    data: {
      deliveryState: "ACCEPTED",
      status: "SUBMITTED",
      externalClaimId: body.data.externalClaimId,
      errorCode: null,
      errorMessage: null,
    },
    select: submissionSelect,
  });
  await recordAudit({
    request,
    actor: user,
    action: "CLAIM_DELIVERY_RECORDED",
    entityType: "EXTERNAL_CLAIM_SUBMISSION",
    entityId: claim.id,
    description: `Linked an unconfirmed-outcome claim to Claims Portal's ${body.data.externalClaimId} for ${claim.member.fullName}`,
    afterData: { deliveryState: "ACCEPTED", externalClaimId: body.data.externalClaimId },
    regionId: claim.member.district?.regionId,
    districtId: claim.member.districtId,
  });
  response.json({ success: true, data: updated });
});

claimsRouter.post("/submissions/bulk/send", async (request, response) => {
  const body = bulkSendSchema.safeParse(request.body);
  if (!body.success) {
    response
      .status(400)
      .json({ success: false, message: "Select between 1 and 100 claims to retry" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  if (!claimsProvider.isConfigured()) {
    response
      .status(503)
      .json({ success: false, message: "Claims Portal submissions are not configured." });
    return;
  }
  const results: Array<{
    id: number;
    success: boolean;
    deliveryState?: string;
    message?: string;
  }> = [];
  for (const id of body.data.claimIds) {
    try {
      const claim = await prisma.externalClaimSubmission.findFirst({
        where: {
          id,
          provider: "Claims System",
          status: "PENDING",
          // UNKNOWN is deliberately excluded -- an unconfirmed outcome needs the per-claim
          // Claims Portal history check (/submissions/:id/possible-matches,
          // /submissions/:id/send), not an unattended bulk retry that risks a real duplicate.
          deliveryState: { in: ["NOT_SENT", "FAILED"] },
          member: { is: memberScope(user) },
          OR: [{ source: "STAFF" }, { source: "MEMBER_PORTAL", reviewedAt: { not: null } }],
        },
        select: {
          id: true,
          memberId: true,
          source: true,
          reviewedAt: true,
          reviewNote: true,
          deliveryState: true,
        },
      });
      if (!claim) {
        results.push({
          id,
          success: false,
          message:
            "Not found, outside your access scope, or not eligible (must be NOT_SENT or FAILED)",
        });
        continue;
      }
      const delivered = await deliverClaim(claim.id, undefined, {
        expectedDeliveryState: claim.deliveryState,
      });
      if (
        claim.source === "MEMBER_PORTAL" &&
        claim.reviewedAt &&
        delivered.deliveryState === "ACCEPTED"
      ) {
        await notifyClaimReview({
          claimId: claim.id,
          memberId: claim.memberId,
          action: "APPROVE",
          reviewedAt: claim.reviewedAt,
          note: claim.reviewNote,
          deliveryState: delivered.deliveryState,
        });
      }
      await recordAudit({
        request,
        actor: user,
        action: "CLAIM_DELIVERY_RECORDED",
        entityType: "EXTERNAL_CLAIM_SUBMISSION",
        entityId: claim.id,
        description:
          claim.deliveryState === "NOT_SENT"
            ? "Recorded delivery of a previously unsent claim (bulk retry)"
            : "Retried delivery of a claim after a previous failed attempt (bulk retry)",
        afterData: { deliveryState: delivered.deliveryState, bulk: true },
      });
      results.push({ id, success: true, deliveryState: delivered.deliveryState });
    } catch (error) {
      results.push({
        id,
        success: false,
        message: error instanceof Error ? error.message : "Delivery failed",
      });
    }
  }
  const succeeded = results.filter((item) => item.success).length;
  const accepted = results.filter((item) => item.deliveryState === "ACCEPTED").length;
  response.json({
    success: true,
    data: {
      requested: results.length,
      succeeded,
      accepted,
      failed: results.length - succeeded,
      results,
    },
  });
});

claimsRouter.post("/submissions/:id/send", async (request, response) => {
  const params = idSchema.safeParse(request.params);
  const body = sendSchema.safeParse(request.body ?? {});
  if (!params.success || !body.success) {
    response.status(400).json({
      success: false,
      message: !body.success
        ? (body.error.issues[0]?.message ?? "Invalid request")
        : "Invalid claim ID",
    });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const claim = await prisma.externalClaimSubmission.findFirst({
    where: {
      id: params.data.id,
      provider: "Claims System",
      status: "PENDING",
      deliveryState: { in: ["NOT_SENT", "FAILED", "UNKNOWN"] },
      member: { is: memberScope(user) },
      OR: [{ source: "STAFF" }, { source: "MEMBER_PORTAL", reviewedAt: { not: null } }],
    },
    select: {
      id: true,
      memberId: true,
      source: true,
      reviewedAt: true,
      reviewNote: true,
      deliveryState: true,
      claimantName: true,
      member: { select: { controllerId: true } },
    },
  });
  if (!claim) {
    response.status(409).json({
      success: false,
      message: "No accessible claim is ready for delivery. Refresh its status.",
    });
    return;
  }
  if (!claimsProvider.isConfigured()) {
    response
      .status(503)
      .json({ success: false, message: "Claims Portal submissions are not configured." });
    return;
  }
  const wasRetry = claim.deliveryState !== "NOT_SENT";
  const historyChecked = claim.deliveryState === "UNKNOWN";
  if (historyChecked) {
    if (!body.data.historyChecked) {
      response.status(409).json({
        success: false,
        message:
          "Check Claims Portal history and confirm there is no matching claim before retrying.",
      });
      return;
    }
    let history: Awaited<ReturnType<typeof claimsProvider.history>>;
    try {
      history = await claimsProvider.history(claim.member.controllerId);
      if (history.some((item) => item.staffId && item.staffId !== claim.member.controllerId))
        throw new Error("History member mismatch");
    } catch {
      await recordAudit({
        request,
        actor: user,
        action: "CLAIM_RETRY_BLOCKED",
        entityType: "EXTERNAL_CLAIM_SUBMISSION",
        entityId: claim.id,
        description: "Unconfirmed delivery retry blocked because history could not be checked",
        afterData: { historyChecked: true, historyCheckOutcome: "UNAVAILABLE" },
      });
      response.status(503).json({
        success: false,
        message:
          "Claims Portal history is unavailable. Retry is blocked until history can be checked.",
      });
      return;
    }
    // A reachable, correctly-scoped history on its own only proves the caller COULD have looked
    // -- it doesn't prove this specific claim isn't already in it, since Mankrado's history
    // response never echoes back our own submissionReference/idempotencyKey for us to match on.
    // This is the best available signal instead: a still-active history entry for the same
    // claimant name. It can't replace the staff member's own check, but it stops a confirmed
    // "historyChecked: true" from sailing through unexamined when the data in hand already shows
    // a likely duplicate.
    const possibleDuplicate = claim.claimantName
      ? history.find(
          (item) =>
            !INACTIVE_HISTORY_STATUS.test(item.status ?? "") &&
            namesLikelyMatch(item.name ?? "", claim.claimantName!),
        )
      : undefined;
    if (possibleDuplicate) {
      if (body.data.confirmNoDuplicate && body.data.note) {
        await recordAudit({
          request,
          actor: user,
          action: "CLAIM_RETRY_DUPLICATE_OVERRIDDEN",
          entityType: "EXTERNAL_CLAIM_SUBMISSION",
          entityId: claim.id,
          description: `Retried delivery despite a likely-matching active Claims Portal claim (${possibleDuplicate.claimNumber}) -- staff confirmed this is not a duplicate: "${body.data.note}"`,
          afterData: {
            historyChecked: true,
            historyCheckOutcome: "CONFIRMED_NOT_A_DUPLICATE",
            matchedClaimNumber: possibleDuplicate.claimNumber,
            note: body.data.note,
          },
        });
        // Falls through to the normal delivery attempt below -- this is the one case where a
        // likely-matching active claim doesn't block the retry, because a human has explicitly
        // confirmed (with a kept reason) that it isn't the same claim.
      } else {
        await recordAudit({
          request,
          actor: user,
          action: "CLAIM_RETRY_BLOCKED",
          entityType: "EXTERNAL_CLAIM_SUBMISSION",
          entityId: claim.id,
          description:
            "Unconfirmed delivery retry blocked -- history already shows a likely-matching active claim",
          afterData: {
            historyChecked: true,
            historyCheckOutcome: "POSSIBLE_DUPLICATE",
            matchedClaimNumber: possibleDuplicate.claimNumber,
          },
        });
        response.status(409).json({
          success: false,
          message: `Claims Portal history already shows an active claim for ${possibleDuplicate.name} (claim ${possibleDuplicate.claimNumber}). Confirm with the insurer whether this is the same claim before retrying.`,
          possibleDuplicate: {
            claimNumber: possibleDuplicate.claimNumber,
            name: possibleDuplicate.name ?? null,
          },
        });
        return;
      }
    }
  }
  const delivered = await deliverClaim(claim.id, undefined, {
    allowUnknown: historyChecked,
    expectedDeliveryState: claim.deliveryState,
  });
  if (
    claim.source === "MEMBER_PORTAL" &&
    claim.reviewedAt &&
    delivered.deliveryState === "ACCEPTED"
  ) {
    await notifyClaimReview({
      claimId: claim.id,
      memberId: claim.memberId,
      action: "APPROVE",
      reviewedAt: claim.reviewedAt,
      note: claim.reviewNote,
      deliveryState: delivered.deliveryState,
    });
  }
  await recordAudit({
    request,
    actor: user,
    action: "CLAIM_DELIVERY_RECORDED",
    entityType: "EXTERNAL_CLAIM_SUBMISSION",
    entityId: claim.id,
    description: wasRetry
      ? "Retried delivery of a claim after a previous failed or unconfirmed attempt"
      : "Recorded delivery of a previously unsent claim",
    afterData: {
      deliveryState: delivered.deliveryState,
      historyChecked,
      historyCheckOutcome: historyChecked ? "SUCCESS" : "NOT_REQUIRED",
    },
  });
  response.json({ success: true, data: delivered });
});

claimsRouter.get("/submissions", async (request, response) => {
  await expireStaleDeliveries();
  const parsed = querySchema.safeParse(request.query);
  if (!parsed.success) {
    response.status(400).json({ success: false, message: "Invalid request" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const { page, limit, status, source, deliveryState, awaitingReview } = parsed.data;
  const where = {
    member: { is: memberScope(user) },
    ...(awaitingReview
      ? {
          status: "PENDING" as const,
          source: "MEMBER_PORTAL" as const,
          reviewedAt: null,
          deliveryState: "NOT_SENT" as const,
        }
      : {
          ...(status ? { status } : {}),
          ...(source ? { source } : {}),
          ...(deliveryState ? { deliveryState } : {}),
        }),
  };
  const [submissions, total] = await Promise.all([
    prisma.externalClaimSubmission.findMany({
      where,
      select: submissionSelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    cachedCount(
      "claims",
      {
        scope: { role: user.role, regionIds: user.regionIds, districtIds: user.districtIds },
        status: parsed.data.status,
        source: parsed.data.source,
        awaitingReview,
      },
      () => prisma.externalClaimSubmission.count({ where }),
    ),
  ]);
  response.json({
    success: true,
    data: submissions,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
});

claimsRouter.get("/submissions/:id", async (request, response) => {
  await expireStaleDeliveries();
  const params = idSchema.safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ success: false, message: "Invalid submission ID" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const submission = await prisma.externalClaimSubmission.findFirst({
    where: { id: params.data.id, member: { is: memberScope(user) } },
    select: {
      ...submissionSelect,
      member: {
        select: {
          id: true,
          controllerId: true,
          fullName: true,
          district: { select: { name: true } },
        },
      },
      claimantType: true,
      claimantIdType: true,
      claimantIdNumber: true,
      claimantContact: true,
      incidentDate: true,
      claimDetails: true,
      paymentMethod: true,
      paymentDetails: true,
      documentIds: true,
      notes: true,
      externalAssessment: true,
    },
  });
  if (!submission) {
    response.status(404).json({ success: false, message: "Claim submission not found" });
    return;
  }
  const documents = submission.documentIds.length
    ? await prisma.storedFile.findMany({
        where: { id: { in: submission.documentIds } },
        select: { id: true, slotKey: true, originalName: true, storedName: true },
      })
    : [];
  response.json({ success: true, data: { ...submission, documents } });
});

// Proxy reads are scoped to locally accessible members before any external request.
claimsRouter.get("/history/:staffId", async (request, response) => {
  const parsed = lookupSchema.safeParse({ staffId: request.params.staffId });
  if (!parsed.success) {
    response.status(400).json({ success: false, message: "Invalid Staff ID" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const member = await prisma.member.findFirst({
    where: { controllerId: parsed.data.staffId, ...memberScope(user) },
    select: { id: true },
  });
  if (!member) {
    response.status(404).json({ success: false, message: "Member not found" });
    return;
  }
  try {
    const history = await claimsProvider.history(parsed.data.staffId);
    if (history.some((item) => item.staffId && item.staffId !== parsed.data.staffId))
      throw new Error("History member mismatch");
    response.json({ success: true, data: history });
  } catch (error) {
    response.status(error instanceof ClaimsProviderUnavailableError ? 503 : 502).json({
      success: false,
      message: "Claims Portal history is unavailable. Local claims remain saved.",
    });
  }
});

claimsRouter.get("/claimdetails/:externalId", async (request, response) => {
  const externalId = z.string().trim().min(1).max(200).safeParse(request.params.externalId);
  if (!externalId.success) {
    response.status(400).json({ success: false, message: "Invalid claim reference" });
    return;
  }
  const user = response.locals.user as AuthenticatedUser;
  const claim = await prisma.externalClaimSubmission.findFirst({
    where: {
      externalClaimId: externalId.data,
      provider: "Claims System",
      member: { is: memberScope(user) },
    },
    select: { id: true, externalClaimId: true, member: { select: { controllerId: true } } },
  });
  if (!claim) {
    response.status(404).json({ success: false, message: "Claim not found" });
    return;
  }
  try {
    const details = await refreshClaimAssessment(
      claim.id,
      claim.externalClaimId!,
      claim.member.controllerId,
    );
    response.json({ success: true, data: details });
  } catch (error) {
    response.status(error instanceof ClaimsProviderUnavailableError ? 503 : 502).json({
      success: false,
      message: "Claims Portal claim details are unavailable. Local details remain saved.",
    });
  }
});
