import { memberChangeCorrectionRouter } from "./member-change-requests.routes.js";
import { notifyChangeRequested } from "../workflows/change-request.notifications.js";
import { refreshClaimAssessment } from "../claims/claims.assessment.js";
import path from "node:path";
import { unlink } from "node:fs/promises";

import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { z } from "zod";

import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import { uniqueFieldLabel, uniqueViolationField } from "../../lib/prisma-errors.js";
import { getCurrentBenefitPlan } from "../benefits/benefit.service.js";
import {
  authenticateMember,
  type AuthenticatedMember,
} from "../../middleware/authenticate-member.js";
import {
  auditLinkChanges,
  memberGhanaCardConflict,
  reconcileSpouseLink,
  relinkSpousesForMember,
  spouseGhanaCardConflict,
} from "../members/member.service.js";
import { recordAudit } from "../audit/audit.service.js";
import { createChangeRequestSchema } from "../workflows/workflow.schemas.js";
import { onboardingDetailsSchema } from "../member-auth/member-auth.schemas.js";
import { verifyMemberPassword } from "../member-auth/member-auth.tokens.js";
import { notifyMember } from "../notifications/notification.service.js";
import { claimsProvider } from "../claims/mankrado.provider.js";
import { ClaimsProviderUnavailableError } from "../claims/claims.provider.js";
import { getOrganizationSettings, publicBranding } from "../settings/settings.service.js";
import { getMemberProfileCompletion } from "./profile-completion.service.js";
import { hasValidFileSignature, memberFileUpload, uploadRoot } from "../files/file.storage.js";

export const memberPortalRouter = Router();

function member(response: Response) {
  return response.locals.member as AuthenticatedMember;
}

function asJson(value: unknown) {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

memberPortalRouter.use(authenticateMember);
memberPortalRouter.use("/change-requests", memberChangeCorrectionRouter);

memberPortalRouter.get("/settings", async (_request, response) => {
  const settings = await getOrganizationSettings();
  response.json({
    success: true,
    data: {
      ...publicBranding(settings),
      address: settings.address,
      privacyNotice: settings.privacyNotice,
    },
  });
});

memberPortalRouter.get("/profile", async (_request, response) => {
  const currentMember = member(response);
  const [profile, benefitPlan, profileCompletion] = await Promise.all([
    prisma.member.findUnique({
      where: { id: currentMember.id },
      select: {
        id: true,
        controllerId: true,
        fullName: true,
        ghanaCardId: true,
        phone: true,
        phoneVerifiedAt: true,
        email: true,
        school: true,
        status: true,
        report20Matched: true,
        district: {
          select: { id: true, name: true, region: { select: { id: true, name: true } } },
        },
        spouse: { select: { id: true, fullName: true, ghanaCardId: true } },
        // The reciprocal side of spouse above -- a Spouse row ELSEWHERE (someone else's own
        // declaration) whose Ghana Card ID matched this member's own card. The member must
        // explicitly confirm or decline it (see POST /spouse-link/:spouseId/confirm below) before
        // it becomes a real, two-sided relationship -- see that route's own comment for why.
        linkedAsSpouseOf: {
          where: { linkConfirmation: null },
          select: {
            id: true,
            fullName: true,
            member: { select: { id: true, controllerId: true, fullName: true } },
          },
        },
        beneficiaries: { orderBy: { id: "asc" } },
      },
    }),
    getCurrentBenefitPlan(),
    getMemberProfileCompletion(currentMember.id),
  ]);
  if (!profileCompletion.complete) {
    const incompleteLabels = profileCompletion.items
      .filter((item) => item.status !== "COMPLETE")
      .map((item) => item.label);
    await notifyMember({
      memberId: currentMember.id,
      type: "PROFILE_COMPLETION_REQUIRED",
      title: "Complete your membership details",
      message: `Please review these details: ${incompleteLabels.join(", ")}.`,
      idempotencyKey: `profile-completion:${currentMember.id}:v1`,
      sendSms: false,
    });
  }
  response.json({ success: true, data: { member: profile, benefitPlan, profileCompletion } });
});

const spouseLinkParamsSchema = z.object({ spouseId: z.coerce.number().int().positive() });
const spouseLinkConfirmSchema = z.object({ accept: z.boolean() });

// A link established by relinkSpousesForMember/reconcileSpouseLink only means someone ELSE
// declared this member as their spouse -- it is one-sided until the declared member themselves
// confirms it here. Accepting creates a real, mirrored Spouse row under this member's own record
// (pointing back at the declarer), so the relationship actually works both ways -- e.g. so this
// member can file a SPOUSE claim naming the declarer, not just the other way around. Declining
// leaves the declarer's own row untouched (it's their data, and may simply be a stale/incorrect
// entry) but marks it so it stops prompting this member again.
memberPortalRouter.post("/spouse-link/:spouseId/confirm", async (request, response) => {
  const params = spouseLinkParamsSchema.safeParse(request.params);
  const body = spouseLinkConfirmSchema.safeParse(request.body);
  if (!params.success || !body.success) {
    response.status(400).json({ success: false, message: "Invalid request" });
    return;
  }
  const currentMember = member(response);
  const link = await prisma.spouse.findFirst({
    where: { id: params.data.spouseId, linkedMemberId: currentMember.id },
    select: {
      id: true,
      member: { select: { id: true, controllerId: true, fullName: true, ghanaCardId: true } },
    },
  });
  if (!link) {
    response.status(404).json({ success: false, message: "Nothing to confirm here." });
    return;
  }

  if (!body.data.accept) {
    await prisma.spouse.update({
      where: { id: link.id },
      data: { linkConfirmation: "DECLINED" },
    });
    await recordAudit({
      request,
      action: "MEMBER_SPOUSE_LINK_DECLINED",
      entityType: "MEMBER",
      entityId: currentMember.id,
      description: `Member ${currentMember.controllerId} said they are not ${link.member.fullName}'s spouse`,
      afterData: { spouseId: link.id, declaredById: link.member.id },
    });
    response.json({ success: true, data: { accepted: false } });
    return;
  }

  const existing = await prisma.member.findUnique({
    where: { id: currentMember.id },
    select: { spouse: { select: { id: true, linkedMemberId: true } } },
  });
  // Mutual declaration: both sides independently declared each other before either confirmed --
  // this member's own existing spouse row already points at the declarer, so there's nothing to
  // merge or overwrite. Just settle both rows as confirmed instead of blocking on "already have a
  // spouse," which would otherwise make this case permanently unconfirmable for either side.
  if (existing?.spouse && existing.spouse.linkedMemberId === link.member.id) {
    await prisma.$transaction([
      prisma.spouse.update({
        where: { id: existing.spouse.id },
        data: { linkConfirmation: "CONFIRMED" },
      }),
      prisma.spouse.update({ where: { id: link.id }, data: { linkConfirmation: "CONFIRMED" } }),
    ]);
    await recordAudit({
      request,
      action: "MEMBER_SPOUSE_LINK_CONFIRMED",
      entityType: "MEMBER",
      entityId: currentMember.id,
      description: `Member ${currentMember.controllerId} confirmed a mutual spouse declaration with ${link.member.fullName}`,
      afterData: { spouseId: link.id, declaredById: link.member.id, mutual: true },
    });
    response.json({ success: true, data: { accepted: true } });
    return;
  }
  if (existing?.spouse) {
    response.status(409).json({
      success: false,
      message: "You already have a spouse on record. Remove it before confirming this one.",
    });
    return;
  }

  try {
    await prisma.$transaction(async (transaction) => {
      // CONFIRMED immediately, not left pending -- the declarer already consented by declaring
      // this relationship first; this mirrored row just completes the other half of the same,
      // already-settled fact. Leaving it null would otherwise prompt the declarer to "confirm"
      // their own declaration right back.
      await transaction.spouse.create({
        data: {
          memberId: currentMember.id,
          fullName: link.member.fullName,
          ghanaCardId: link.member.ghanaCardId,
          linkedMemberId: link.member.id,
          linkConfirmation: "CONFIRMED",
        },
      });
      await transaction.member.update({
        where: { id: currentMember.id },
        data: { spouseDeclarationStatus: "HAS_SPOUSE" },
      });
      await transaction.spouse.update({
        where: { id: link.id },
        data: { linkConfirmation: "CONFIRMED" },
      });
    });
  } catch (error) {
    // Covers both a genuine ghanaCardId race (someone else's row just claimed it) and a
    // concurrent double-submit of this same confirmation racing on Spouse.memberId's own
    // uniqueness -- uniqueFieldLabel reports whichever one actually fired, rather than assuming.
    const violatedField = uniqueViolationField(error);
    if (violatedField !== null) {
      response.status(409).json({
        success: false,
        message: `${uniqueFieldLabel(violatedField)} is already in use by another record.`,
      });
      return;
    }
    throw error;
  }
  await recordAudit({
    request,
    action: "MEMBER_SPOUSE_LINK_CONFIRMED",
    entityType: "MEMBER",
    entityId: currentMember.id,
    description: `Member ${currentMember.controllerId} confirmed ${link.member.fullName} as their spouse`,
    afterData: { spouseId: link.id, declaredById: link.member.id },
  });
  response.json({ success: true, data: { accepted: true } });
});

memberPortalRouter.patch("/profile-completion/dismiss", async (request, response) => {
  const currentMember = member(response);
  const dismissedAt = new Date();
  await prisma.member.update({
    where: { id: currentMember.id },
    data: { profileCompletionDismissedAt: dismissedAt },
  });
  await recordAudit({
    request,
    action: "MEMBER_PROFILE_COMPLETION_DISMISSED",
    entityType: "MEMBER",
    entityId: currentMember.id,
    description: `Member ${currentMember.controllerId} chose to complete their profile later`,
    afterData: { profileCompletionDismissedAt: dismissedAt },
  });
  response.json({ success: true, data: { dismissedAt } });
});

// The member's email is a contact/sign-in-recovery channel, not a membership record, so it is
// updated directly instead of going through a staff-reviewed change request. The current password
// is required because the email controls password resets: a briefly unattended session must not
// be enough to redirect account recovery to someone else's inbox.
const updateMemberEmailSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254),
  currentPassword: z.string().max(128).optional(),
});

memberPortalRouter.patch("/email", async (request, response) => {
  const parsed = updateMemberEmailSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      success: false,
      message: parsed.error.issues[0]?.message ?? "Enter a valid email address",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
    return;
  }
  const currentMember = member(response);
  const existing = await prisma.member.findUnique({
    where: { id: currentMember.id },
    select: { id: true, email: true, passwordHash: true },
  });
  if (!existing) {
    response.status(404).json({ success: false, message: "Membership not found" });
    return;
  }
  if (existing.passwordHash) {
    const currentPassword = parsed.data.currentPassword ?? "";
    if (!currentPassword || !(await verifyMemberPassword(existing.passwordHash, currentPassword))) {
      response.status(400).json({
        success: false,
        message: "Your current password is incorrect",
        errors: [{ field: "currentPassword", message: "Your current password is incorrect" }],
      });
      return;
    }
  }
  const email = parsed.data.email;
  if (existing.email === email) {
    response.json({ success: true, data: { email } });
    return;
  }
  const duplicate = await prisma.member.findUnique({ where: { email }, select: { id: true } });
  if (duplicate && duplicate.id !== existing.id) {
    response.status(409).json({
      success: false,
      message: "This email is already registered to another membership.",
    });
    return;
  }
  try {
    await prisma.$transaction([
      prisma.member.update({ where: { id: existing.id }, data: { email } }),
      // Reset links already sent to the old address must stop working once it is replaced.
      prisma.memberPasswordResetToken.updateMany({
        where: { memberId: existing.id, consumedAt: null },
        data: { consumedAt: new Date() },
      }),
    ]);
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") {
      response.status(409).json({
        success: false,
        message: "This email is already registered to another membership.",
      });
      return;
    }
    throw error;
  }
  await recordAudit({
    request,
    action: "MEMBER_EMAIL_UPDATED",
    entityType: "MEMBER",
    entityId: existing.id,
    description: `Member ${currentMember.controllerId} updated their email address`,
    beforeData: { email: existing.email },
    afterData: { email },
  });
  response.json({ success: true, data: { email } });
});

// A member's own phone number is applied immediately, never gated behind a staff-reviewed
// MEMBER_DETAILS change request like fullName/ghanaCardId/school -- see
// workflow.schemas.ts's memberDetailsChangeSchema for why. Otherwise mirrors PATCH /email exactly:
// current-password confirmation, a friendly 409 on a duplicate, immediate apply.
const updateMemberPhoneSchema = z.object({
  phone: z.string().trim().min(7).max(30),
  currentPassword: z.string().max(128).optional(),
});

memberPortalRouter.patch("/phone", async (request, response) => {
  const parsed = updateMemberPhoneSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      success: false,
      message: parsed.error.issues[0]?.message ?? "Enter a valid phone number",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
    return;
  }
  const currentMember = member(response);
  const existing = await prisma.member.findUnique({
    where: { id: currentMember.id },
    select: { id: true, phone: true, passwordHash: true },
  });
  if (!existing) {
    response.status(404).json({ success: false, message: "Membership not found" });
    return;
  }
  if (existing.passwordHash) {
    const currentPassword = parsed.data.currentPassword ?? "";
    if (!currentPassword || !(await verifyMemberPassword(existing.passwordHash, currentPassword))) {
      response.status(400).json({
        success: false,
        message: "Your current password is incorrect",
        errors: [{ field: "currentPassword", message: "Your current password is incorrect" }],
      });
      return;
    }
  }
  const phone = parsed.data.phone;
  if (existing.phone === phone) {
    response.json({ success: true, data: { phone } });
    return;
  }
  const duplicate = await prisma.member.findUnique({ where: { phone }, select: { id: true } });
  if (duplicate && duplicate.id !== existing.id) {
    response.status(409).json({
      success: false,
      message: "This phone number is already registered to another membership.",
    });
    return;
  }
  try {
    // Unverified until confirmed again -- mirrors the existing MEMBER_DETAILS approval path's
    // own phoneVerifiedAt reset in change-request.decision.ts.
    await prisma.member.update({
      where: { id: existing.id },
      data: { phone, phoneVerifiedAt: null },
    });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") {
      response.status(409).json({
        success: false,
        message: "This phone number is already registered to another membership.",
      });
      return;
    }
    throw error;
  }
  await recordAudit({
    request,
    action: "MEMBER_PHONE_UPDATED",
    entityType: "MEMBER",
    entityId: existing.id,
    description: `Member ${currentMember.controllerId} updated their phone number`,
    beforeData: { phone: existing.phone },
    afterData: { phone },
  });
  response.json({ success: true, data: { phone } });
});

memberPortalRouter.patch("/profile-completion/spouse-declaration", async (request, response) => {
  const parsed = z.object({ hasSpouse: z.literal(false) }).safeParse(request.body);
  if (!parsed.success) {
    response
      .status(400)
      .json({ success: false, message: "Confirm that no spouse should be recorded" });
    return;
  }
  const currentMember = member(response);
  const [existingSpouse, pendingRequest] = await Promise.all([
    prisma.spouse.findUnique({ where: { memberId: currentMember.id }, select: { id: true } }),
    prisma.memberChangeRequest.findFirst({
      where: { memberId: currentMember.id, type: "SPOUSE", status: "PENDING" },
      select: { id: true },
    }),
  ]);
  if (existingSpouse) {
    response.status(409).json({
      success: false,
      message: "A spouse is already recorded. Submit a change request if this is incorrect.",
    });
    return;
  }
  if (pendingRequest) {
    response
      .status(409)
      .json({ success: false, message: "A spouse request is already awaiting review" });
    return;
  }
  await prisma.member.update({
    where: { id: currentMember.id },
    data: { spouseDeclarationStatus: "NONE" },
  });
  await recordAudit({
    request,
    action: "MEMBER_SPOUSE_NONE_DECLARED",
    entityType: "MEMBER",
    entityId: currentMember.id,
    description: `Member ${currentMember.controllerId} declared that no spouse should be recorded`,
    beforeData: { spouseDeclarationStatus: "UNKNOWN" },
    afterData: { spouseDeclarationStatus: "NONE" },
  });
  response.json({ success: true, data: await getMemberProfileCompletion(currentMember.id) });
});

// Direct-write onboarding, distinct from the change-request flow above: this only ever fills in
// currently-blank fields on a brand-new profile (right after account setup), so there is nothing
// to review — an established profile can only be edited afterward via a change request, which is
// where the approval step actually earns its keep.
memberPortalRouter.post("/onboarding", async (request, response) => {
  const parsed = onboardingDetailsSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      success: false,
      message: "Enter valid details to continue",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
    return;
  }
  const currentMember = member(response);
  const { ghanaCardId, spouse, beneficiaries } = parsed.data;

  if (spouse?.ghanaCardId && spouse.ghanaCardId === ghanaCardId) {
    response
      .status(400)
      .json({ success: false, message: "Member and spouse cannot use the same Ghana Card ID." });
    return;
  }

  const existing = await prisma.member.findUniqueOrThrow({
    where: { id: currentMember.id },
    select: {
      ghanaCardId: true,
      spouse: { select: { id: true } },
      _count: { select: { beneficiaries: true } },
    },
  });
  // Only a real conflict if the member is actually trying to (re-)submit one -- the frontend
  // omits this field entirely once it already has a value on file, so ghanaCardId being present
  // here always means the member typed a new one, never a re-echo of what's already recorded.
  if (ghanaCardId && existing.ghanaCardId) {
    response.status(409).json({
      success: false,
      message: "Your Ghana Card is already on record. Submit a change request to update it.",
    });
    return;
  }
  if (!ghanaCardId && !existing.ghanaCardId) {
    response.status(400).json({ success: false, message: "Enter your Ghana Card ID" });
    return;
  }
  if (spouse && existing.spouse) {
    response.status(409).json({
      success: false,
      message: "A spouse is already recorded. Submit a change request to update it.",
    });
    return;
  }
  // A member enrolled by staff may already have a beneficiary on file -- this endpoint only runs
  // because *some* completion item is missing (often just the Ghana Card ID), so don't force
  // submitting another one just to satisfy a count that's already met.
  if (existing._count.beneficiaries === 0 && beneficiaries.length === 0) {
    response.status(400).json({ success: false, message: "Add at least one beneficiary" });
    return;
  }
  if (existing._count.beneficiaries + beneficiaries.length > 10) {
    response
      .status(409)
      .json({ success: false, message: "Up to 10 beneficiaries can be recorded in total." });
    return;
  }

  // Only checks for a conflicting MEMBER row -- a card already sitting on someone else's spouse
  // row is no longer a block here (a member's own self-registration must never be blocked by a
  // third party's stale spouse entry about them; the two get linked instead, see below).
  if (ghanaCardId && (await memberGhanaCardConflict(ghanaCardId, { memberId: currentMember.id }))) {
    response.status(409).json({
      success: false,
      message: "This Ghana Card ID is already registered to another membership.",
    });
    return;
  }
  // Only checks for a conflicting SPOUSE row -- declaring as spouse someone who is themselves
  // already an enrolled GNAT member is allowed (that's the whole point of this feature); it gets
  // linked instead of blocked, below.
  if (spouse?.ghanaCardId && (await spouseGhanaCardConflict(spouse.ghanaCardId))) {
    response.status(409).json({
      success: false,
      message: "This Ghana Card ID is already registered to another spouse.",
    });
    return;
  }

  const { spouseId, linkChanges } = await prisma.$transaction(async (transaction) => {
    const updatedMember = await transaction.member.update({
      where: { id: currentMember.id },
      data: {
        // Omitted (not just falsy) when already on file -- Prisma drops an undefined key
        // entirely, leaving the existing value untouched rather than nulling it out.
        ...(ghanaCardId ? { ghanaCardId } : {}),
        // Only touch this when the submission actually changes the spouse picture. A staff
        // enrollment may already have recorded a real spouse (and set this to HAS_SPOUSE) before
        // the member ever reaches this step -- if the member then submits no spouse here (the
        // field is optional), that must NOT be read as "member declared no spouse" and overwrite
        // the correct HAS_SPOUSE status while the actual spouse record is left untouched.
        spouseDeclarationStatus: spouse ? "HAS_SPOUSE" : existing.spouse ? undefined : "NONE",
      },
    });
    const createdSpouse = spouse
      ? await transaction.spouse.create({
          data: {
            memberId: currentMember.id,
            fullName: spouse.fullName,
            ghanaCardId: spouse.ghanaCardId ?? null,
          },
        })
      : null;
    await transaction.beneficiary.createMany({
      data: beneficiaries.map((item) => ({
        memberId: currentMember.id,
        fullName: item.fullName,
        relationship: item.relationship,
        dateOfBirth: item.dateOfBirth ?? null,
        trusteeName: item.trusteeName ?? null,
        trusteeGhanaCardId: item.trusteeGhanaCardId ?? null,
      })),
    });
    // A self-registering member is typically still PENDING here, so this won't establish a link
    // yet (correct -- see decision 4); the real link happens at approval. Still called for
    // consistency and to catch the rarer case of an already-ACTIVE/FLAGGED member completing
    // this step.
    const changes = ghanaCardId
      ? await relinkSpousesForMember(transaction, currentMember.id, updatedMember.ghanaCardId)
      : [];
    if (createdSpouse) {
      const change = await reconcileSpouseLink(
        transaction,
        createdSpouse.id,
        createdSpouse.ghanaCardId,
        currentMember.id,
        undefined,
      );
      if (change) changes.push(change);
    }
    return { spouseId: createdSpouse?.id ?? null, linkChanges: changes };
  });
  await auditLinkChanges(request, null, linkChanges);

  await recordAudit({
    request,
    action: "MEMBER_ONBOARDING_DETAILS_SUBMITTED",
    entityType: "MEMBER",
    entityId: currentMember.id,
    description: `Member ${currentMember.controllerId} recorded their Ghana Card and policy details during account setup`,
    afterData: { ghanaCardId, hasSpouse: Boolean(spouse), beneficiaryCount: beneficiaries.length },
  });
  response.status(201).json({ success: true, data: { spouseId } });
});

function receiveMarriageCertificate(request: Request, response: Response, next: NextFunction) {
  memberFileUpload.single("file")(request, response, (error) => {
    if (!error) return next();
    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      response
        .status(413)
        .json({ success: false, message: "File exceeds the configured upload limit" });
      return;
    }
    response.status(400).json({
      success: false,
      message: error instanceof Error ? error.message : "File upload failed",
    });
  });
}

memberPortalRouter.post(
  "/spouse/marriage-certificate",
  receiveMarriageCertificate,
  async (request, response) => {
    if (!request.file) {
      response
        .status(400)
        .json({ success: false, message: "Attach one file using the 'file' field" });
      return;
    }
    if (!(await hasValidFileSignature(request.file.path, request.file.mimetype))) {
      await unlink(request.file.path).catch(() => undefined);
      response
        .status(400)
        .json({ success: false, message: "File content does not match its declared type" });
      return;
    }

    const currentMember = member(response);
    const spouse = await prisma.spouse.findUnique({
      where: { memberId: currentMember.id },
      select: { id: true },
    });
    if (!spouse) {
      await unlink(request.file.path).catch(() => undefined);
      response.status(409).json({
        success: false,
        message: "Add your spouse's details before uploading a marriage certificate",
      });
      return;
    }

    const storagePath = path.posix.join("member-files", request.file.filename);
    const downloadPath = `/api/files/${request.file.filename}`;
    const file = await prisma.storedFile.create({
      data: {
        category: "MARRIAGE_CERTIFICATE",
        originalName: path.basename(request.file.originalname),
        storedName: request.file.filename,
        mimeType: request.file.mimetype,
        sizeBytes: request.file.size,
        storagePath,
        downloadPath,
        memberId: currentMember.id,
        spouseId: spouse.id,
        uploadedByMemberId: currentMember.id,
      },
      select: {
        id: true,
        category: true,
        originalName: true,
        mimeType: true,
        sizeBytes: true,
        createdAt: true,
      },
    });
    await recordAudit({
      request,
      action: "MEMBER_FILE_UPLOADED",
      entityType: "STORED_FILE",
      entityId: file.id,
      description: `Member ${currentMember.controllerId} uploaded a marriage certificate`,
      afterData: {
        category: file.category,
        originalName: file.originalName,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
      },
    });
    response.status(201).json({ success: true, data: file });
  },
);

const claimSelect = {
  id: true,
  provider: true,
  deliveryState: true,
  externalStatus: true,
  reviewedAt: true,
  externalClaimId: true,
  formUrl: true,
  status: true,
  source: true,
  claimType: true,
  claimantType: true,
  claimDetails: true,
  estimatedAmount: true,
  reviewNote: true,
  errorMessage: true,
  submittedAt: true,
  lastSyncedAt: true,
  createdAt: true,
} as const;

memberPortalRouter.get("/claims", async (_request, response) => {
  const claims = await prisma.externalClaimSubmission.findMany({
    where: { memberId: member(response).id },
    select: claimSelect,
    orderBy: { createdAt: "desc" },
  });
  response.json({ success: true, data: claims });
});

// Registered before /claims/:id -- Express matches in declaration order (unlike React Router,
// it does not rank a static segment over a dynamic one), so this would otherwise be swallowed by
// the :id route and fail its "must be a positive integer" parse.
// Mirrors the staff GET /claims/history/:staffId endpoint (claims.routes.ts) but scoped to the
// authenticated member's own controllerId -- no staffId param, so a member can never look up
// another member's Mankrado history the way a staff request could deliberately or accidentally do.
memberPortalRouter.get("/claims/history", async (_request, response) => {
  const currentMember = member(response);
  try {
    const history = await claimsProvider.history(currentMember.controllerId);
    if (history.some((item) => item.staffId && item.staffId !== currentMember.controllerId))
      throw new Error("History member mismatch");
    response.json({ success: true, data: history });
  } catch (error) {
    response.status(error instanceof ClaimsProviderUnavailableError ? 503 : 502).json({
      success: false,
      message: "Claims Portal history is unavailable. Local claims remain saved.",
    });
  }
});

memberPortalRouter.get("/claims/:id", async (request, response) => {
  const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ success: false, message: "Invalid claim ID" });
    return;
  }
  const currentMember = member(response);
  const claim = await prisma.externalClaimSubmission.findFirst({
    where: { id: params.data.id, memberId: currentMember.id },
    select: {
      ...claimSelect,
      claimantIdType: true,
      claimantName: true,
      member: {
        select: {
          id: true,
          controllerId: true,
          fullName: true,
          district: { select: { name: true } },
        },
      },
      submittedBy: { select: { id: true, fullName: true } },
      submittedByMember: { select: { id: true, fullName: true, controllerId: true } },
      reviewedBy: { select: { id: true, fullName: true } },
      externalAssessment: true,
      claimantIdNumber: true,
      claimantContact: true,
      paymentMethod: true,
      paymentDetails: true,
      documentIds: true,
      notes: true,
    },
  });
  if (!claim) {
    response.status(404).json({ success: false, message: "Claim not found" });
    return;
  }
  const documents = claim.documentIds.length
    ? await prisma.storedFile.findMany({
        where: {
          id: { in: claim.documentIds },
          memberId: currentMember.id,
          category: "CLAIM_DOCUMENT",
        },
        select: { id: true, slotKey: true, originalName: true },
      })
    : [];
  response.json({ success: true, data: { ...claim, documents } });
});

memberPortalRouter.get("/claims/:id/assessment", async (request, response) => {
  const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ success: false, message: "Invalid claim ID" });
    return;
  }
  const currentMember = member(response);
  const claim = await prisma.externalClaimSubmission.findFirst({
    where: { id: params.data.id, memberId: currentMember.id, provider: "Claims System" },
    select: { id: true, externalClaimId: true },
  });
  if (!claim?.externalClaimId) {
    response.status(404).json({
      success: false,
      message: "No Claims Portal assessment is available for this claim yet",
    });
    return;
  }
  try {
    const details = await refreshClaimAssessment(
      claim.id,
      claim.externalClaimId,
      currentMember.controllerId,
    );
    response.json({ success: true, data: details });
  } catch (error) {
    response.status(error instanceof ClaimsProviderUnavailableError ? 503 : 502).json({
      success: false,
      message:
        "Claims Portal assessment is unavailable. Your saved claim details remain available.",
    });
  }
});

memberPortalRouter.get("/claims/:id/documents/:documentId", async (request, response) => {
  const params = z
    .object({
      id: z.coerce.number().int().positive(),
      documentId: z.coerce.number().int().positive(),
    })
    .safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ success: false, message: "Invalid claim document" });
    return;
  }
  const currentMember = member(response);
  const claim = await prisma.externalClaimSubmission.findFirst({
    where: { id: params.data.id, memberId: currentMember.id },
    select: { documentIds: true },
  });
  if (!claim?.documentIds.includes(params.data.documentId)) {
    response.status(404).json({ success: false, message: "Claim document not found" });
    return;
  }
  const file = await prisma.storedFile.findFirst({
    where: { id: params.data.documentId, memberId: currentMember.id, category: "CLAIM_DOCUMENT" },
    select: { storagePath: true, originalName: true, mimeType: true },
  });
  if (!file) {
    response.status(404).json({ success: false, message: "Claim document not found" });
    return;
  }
  const absolute = path.resolve(uploadRoot, file.storagePath);
  if (!absolute.startsWith(`${uploadRoot}${path.sep}`)) {
    response.status(404).json({ success: false, message: "Claim document not found" });
    return;
  }
  response.setHeader("Cache-Control", "private, no-store");
  response.type(file.mimeType);
  response.attachment(file.originalName);
  response.sendFile(absolute, (error) => {
    if (error && !response.headersSent)
      response
        .status(404)
        .json({ success: false, message: "Stored claim document is unavailable" });
  });
});

memberPortalRouter.get("/change-requests", async (_request, response) => {
  const requests = await prisma.memberChangeRequest.findMany({
    where: { memberId: member(response).id },
    select: {
      id: true,
      type: true,
      status: true,
      targetBeneficiaryId: true,
      proposedData: true,
      requestNote: true,
      reviewNote: true,
      requestedAt: true,
      reviewedAt: true,
      updatedAt: true,
    },
    orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
  });
  response.json({ success: true, data: requests });
});

memberPortalRouter.post("/change-requests", async (request, response) => {
  const parsed = createChangeRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({
      success: false,
      message: "Invalid change request",
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
    return;
  }
  const currentMember = member(response);
  const targetId = "targetBeneficiaryId" in parsed.data ? parsed.data.targetBeneficiaryId : null;
  if (targetId) {
    const target = await prisma.beneficiary.findFirst({
      where: { id: targetId, memberId: currentMember.id },
      select: { id: true },
    });
    if (!target) {
      response.status(404).json({ success: false, message: "Beneficiary not found" });
      return;
    }
  }
  const duplicate = await prisma.memberChangeRequest.findFirst({
    where: {
      memberId: currentMember.id,
      type: parsed.data.type,
      targetBeneficiaryId: targetId,
      status: "PENDING",
    },
    select: { id: true },
  });
  if (duplicate) {
    response.status(409).json({
      success: false,
      message: "A matching change request is already pending",
      existingRequestId: duplicate.id,
    });
    return;
  }
  const item = await prisma.memberChangeRequest.create({
    data: {
      memberId: currentMember.id,
      type: parsed.data.type,
      targetBeneficiaryId: targetId,
      proposedData: "proposedData" in parsed.data ? asJson(parsed.data.proposedData) : undefined,
      requestNote: parsed.data.requestNote,
    },
  });
  await recordAudit({
    request,
    action: "MEMBER_SELF_SERVICE_CHANGE_REQUESTED",
    entityType: "MEMBER_CHANGE_REQUEST",
    entityId: item.id,
    description: `Member ${currentMember.controllerId} requested a ${item.type} change`,
    afterData: { memberId: currentMember.id, type: item.type },
  });
  await notifyChangeRequested(item);
  response.status(201).json({ success: true, data: item });
});

memberPortalRouter.patch("/change-requests/:id/cancel", async (request, response) => {
  const params = z.object({ id: z.coerce.number().int().positive() }).safeParse(request.params);
  if (!params.success) {
    response.status(400).json({ success: false, message: "Invalid change request ID" });
    return;
  }

  const version = z
    .object({ expectedUpdatedAt: z.iso.datetime().optional() })
    .safeParse(request.body ?? {});
  if (!version.success) {
    response.status(400).json({ success: false, message: "Invalid request version" });
    return;
  }
  const currentMember = member(response);
  const item = await prisma.memberChangeRequest.findFirst({
    where: { id: params.data.id, memberId: currentMember.id },
    select: { id: true, type: true, status: true, updatedAt: true },
  });
  if (!item) {
    response.status(404).json({ success: false, message: "Change request not found" });
    return;
  }
  if (
    version.data.expectedUpdatedAt &&
    item.updatedAt.toISOString() !== version.data.expectedUpdatedAt
  ) {
    response
      .status(409)
      .json({ success: false, message: "This request changed. Refresh it before cancelling." });
    return;
  }
  if (item.status !== "PENDING") {
    response
      .status(409)
      .json({ success: false, message: "Only pending requests can be cancelled" });
    return;
  }

  const updated = await prisma.memberChangeRequest.updateMany({
    where: {
      id: item.id,
      memberId: currentMember.id,
      status: "PENDING",
      updatedAt: item.updatedAt,
    },
    data: { status: "CANCELLED", reviewedAt: new Date() },
  });
  if (updated.count === 0) {
    response.status(409).json({ success: false, message: "This request is no longer pending" });
    return;
  }

  await recordAudit({
    request,
    action: "MEMBER_SELF_SERVICE_CHANGE_CANCELLED",
    entityType: "MEMBER_CHANGE_REQUEST",
    entityId: item.id,
    description: `Member ${currentMember.controllerId} cancelled a ${item.type} change request`,
    beforeData: item,
    afterData: { ...item, status: "CANCELLED" },
  });
  response.json({ success: true, data: { id: item.id, status: "CANCELLED" } });
});
