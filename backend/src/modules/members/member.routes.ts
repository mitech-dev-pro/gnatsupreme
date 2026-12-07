import { memberSearchWhere } from "./member.search.js";
import { Router, type Response } from "express";
import type { ZodError } from "zod";
import {
  auditLinkChanges,
  findAccessibleMember,
  memberGhanaCardConflict,
  memberInclude,
  memberListInclude,
  monthStart,
  reasonLabel,
  reconcileSpouseLink,
  relinkSpousesForMember,
  spouseGhanaCardConflict,
} from "./member.service.js";

import { invalidateMemberAuth } from "../../lib/auth-cache.js";
import { cachedCount } from "../../lib/cached-count.js";
import { prisma } from "../../lib/prisma.js";
import { uniqueFieldLabel, uniqueViolationField } from "../../lib/prisma-errors.js";
import { authenticate, type AuthenticatedUser } from "../../middleware/authenticate.js";
import { authorizeRoles } from "../../middleware/authorize.js";
import { recordAudit } from "../audit/audit.service.js";
import { generateTempPassword, hashMemberPassword } from "../member-auth/member-auth.tokens.js";
import {
  canAccessDistrict,
  resolveMemberScope,
  resolveMemberSearchScope,
} from "./member.access.js";
import { resolveMemberRegionId } from "./member-region.js";
import {
  beneficiaryBaseSchema,
  beneficiaryIdParamsSchema,
  beneficiarySchema,
  createMemberSchema,
  memberIdParamsSchema,
  memberQuerySchema,
  memberSchoolsQuerySchema,
  memberStatsQuerySchema,
  spouseSchema,
  updateMemberSchema,
} from "./member.schemas.js";

export const memberRouter = Router();

function currentUser(response: Response) {
  return response.locals.user as AuthenticatedUser;
}

function validationFailure(response: Response, error: ZodError) {
  response.status(400).json({
    success: false,
    message: "Invalid request",
    errors: error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message })),
  });
}

function simpleFailure(response: Response, field: string, message: string) {
  response.status(400).json({ success: false, message, errors: [{ field, message }] });
}

// A DISTRICT_ADMIN's own regions -- the distinct set of regions covered by their districts,
// looked up fresh rather than cached on the JWT (a district's region essentially never changes,
// but this keeps it authoritative). In practice DISTRICT_ADMIN always has a district forced
// before this is used (create force-overrides one of their own districts; update's
// canAccessDistrict gate keeps any supplied district in scope), so this is a defensive
// fallback, not DISTRICT_ADMIN's normal path.
async function districtAdminOwnRegionIds(user: AuthenticatedUser): Promise<number[]> {
  if (!user.districtIds.length) return [];
  const districts = await prisma.district.findMany({
    where: { id: { in: user.districtIds } },
    select: { regionId: true },
  });
  return [...new Set(districts.map((d) => d.regionId))];
}

memberRouter.use(authenticate);

memberRouter.get("/", async (request, response) => {
  const query = memberQuerySchema.safeParse(request.query);
  if (!query.success) return validationFailure(response, query.error);

  const user = currentUser(response);
  const {
    page,
    limit,
    search,
    status,
    regionId,
    districtId,
    school,
    missingFromReport20,
    registered,
    employmentCategory,
  } = query.data;
  const requestedScope = resolveMemberScope(user, { regionId, districtId });
  const where = {
    ...requestedScope,
    ...(status ? { status } : {}),
    ...(school ? { school } : {}),
    ...(missingFromReport20 ? { missingFromReport20At: { not: null } } : {}),
    ...(employmentCategory ? { employmentCategory } : {}),
    // "Registered" mirrors /stats' registeredMembers count: has the member completed
    // self-service account setup (passwordHash set via /member-auth/setup-account)?
    ...(registered === "true"
      ? { passwordHash: { not: null } }
      : registered === "false"
        ? { passwordHash: null }
        : {}),
    ...(await memberSearchWhere(search, resolveMemberSearchScope(user, { regionId, districtId }))),
  };

  const [members, total] = await Promise.all([
    prisma.member.findMany({
      where,
      include: memberListInclude,
      orderBy: [{ status: "asc" }, { updatedAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    cachedCount(
      "members",
      {
        scope: { role: user.role, regionIds: user.regionIds, districtIds: user.districtIds },
        where,
      },
      () => prisma.member.count({ where }),
    ),
  ]);
  response.json({
    success: true,
    data: members,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  });
});

memberRouter.get("/stats", async (request, response) => {
  const query = memberStatsQuerySchema.safeParse(request.query);
  if (!query.success) return validationFailure(response, query.error);

  const user = currentUser(response);
  const { regionId, districtId, school, missingFromReport20 } = query.data;
  const scope = {
    ...resolveMemberScope(user, { regionId, districtId }),
    ...(school ? { school } : {}),
    ...(missingFromReport20 ? { missingFromReport20At: { not: null } } : {}),
  };
  const firstOfMonth = monthStart(new Date());

  const [
    statusGroups,
    missingFromReport20Count,
    newThisMonth,
    removalsThisMonth,
    registeredMembers,
  ] = await Promise.all([
    prisma.member.groupBy({ by: ["status"], where: scope, _count: { _all: true } }),
    prisma.member.count({ where: { ...scope, missingFromReport20At: { not: null } } }),
    prisma.member.count({ where: { ...scope, createdAt: { gte: firstOfMonth } } }),
    prisma.memberWorkflowEvent.groupBy({
      by: ["reason"],
      where: { toStatus: "REMOVED", createdAt: { gte: firstOfMonth }, member: { is: scope } },
      _count: { _all: true },
    }),
    // "Registered" means the member has completed self-service account setup (set a
    // password via /member-auth/setup-account) -- distinct from totalMembers, which counts
    // every member record regardless of whether they've ever activated a portal account.
    prisma.member.count({ where: { ...scope, passwordHash: { not: null } } }),
  ]);

  const statusCounts = Object.fromEntries(statusGroups.map((g) => [g.status, g._count._all]));
  const totalMembers = statusGroups.reduce((total, g) => total + g._count._all, 0);
  const activeCount = statusCounts.ACTIVE ?? 0;
  const activeCoveragePct = totalMembers ? Math.round((activeCount / totalMembers) * 1000) / 10 : 0;

  const nonZeroReasons = removalsThisMonth
    .filter((g) => g.reason !== null && g._count._all > 0)
    .sort((a, b) => b._count._all - a._count._all);
  const removedTotal = nonZeroReasons.reduce((total, g) => total + g._count._all, 0);
  const shown = nonZeroReasons.slice(0, 2);
  const remainder = nonZeroReasons.slice(2).reduce((total, g) => total + g._count._all, 0);
  const removedBreakdownNote = shown.length
    ? shown.map((g) => `${g._count._all} ${reasonLabel(g.reason!)}`).join(" · ") +
      (remainder > 0 ? ` · +${remainder} more` : "")
    : "No removals this month";

  response.json({
    success: true,
    data: {
      totalMembers,
      newThisMonth,
      activeCoverage: activeCount,
      activeCoveragePct,
      registeredMembers,
      report20Mismatch: missingFromReport20Count,
      removedThisMonth: removedTotal,
      removedBreakdownNote,
    },
  });
});

memberRouter.get("/schools", async (request, response) => {
  const query = memberSchoolsQuerySchema.safeParse(request.query);
  if (!query.success) return validationFailure(response, query.error);

  const user = currentUser(response);
  // A single-district admin's own district is inferred as today; a multi-district admin must
  // supply one explicitly (resolveMemberScope ANDs it with their own scope below, so an
  // out-of-scope value yields zero rows rather than a leak).
  const districtId =
    query.data.districtId ??
    (user.role === "DISTRICT_ADMIN" && user.districtIds.length === 1
      ? user.districtIds[0]
      : undefined);
  if (!districtId) {
    response.status(400).json({
      success: false,
      message: "Invalid request",
      errors: [{ field: "districtId", message: "districtId is required" }],
    });
    return;
  }

  const rows = await prisma.member.findMany({
    where: resolveMemberScope(user, { districtId }),
    select: { school: true },
    distinct: ["school"],
    orderBy: { school: "asc" },
  });
  response.json({ success: true, data: rows.map((row) => row.school) });
});

memberRouter.get("/:id", async (request, response) => {
  const params = memberIdParamsSchema.safeParse(request.params);
  if (!params.success) return validationFailure(response, params.error);

  const member = await findAccessibleMember(params.data.id, currentUser(response));
  if (!member) {
    response.status(404).json({ success: false, message: "Member not found" });
    return;
  }
  response.json({ success: true, data: member });
});

memberRouter.post("/", async (request, response) => {
  const parsed = createMemberSchema.safeParse(request.body);
  if (!parsed.success) return validationFailure(response, parsed.error);

  const user = currentUser(response);
  // DISTRICT_ADMIN always enrolls into their own district, regardless of employment category --
  // a district-less non-teaching member would otherwise be invisible on this admin's own list
  // (REGIONAL_ADMIN/SUPER_ADMIN/NATIONAL_ADMIN are the only roles that can create one). A
  // single-district admin keeps today's unconditional force-override, since AddMember.tsx
  // sends a districtId for every role and validating a single-district admin's pick would be a
  // new regression. A multi-district admin's pick is validated/required instead -- this is the
  // most important security check in this change (most DISTRICT_ADMIN accounts in the real GNAT
  // rollout are multi-district, not single).
  let districtId: number | null | undefined;
  if (user.role === "DISTRICT_ADMIN") {
    if (user.districtIds.length === 1) {
      districtId = user.districtIds[0];
    } else if (
      parsed.data.districtId !== undefined &&
      parsed.data.districtId !== null &&
      user.districtIds.includes(parsed.data.districtId)
    ) {
      districtId = parsed.data.districtId;
    } else if (parsed.data.districtId) {
      return simpleFailure(response, "districtId", "You cannot enroll members in this district");
    } else {
      return simpleFailure(
        response,
        "districtId",
        "Select which of your districts this member belongs to",
      );
    }
  } else {
    districtId = parsed.data.districtId;
  }

  if (districtId && !(await canAccessDistrict(user, districtId))) {
    response
      .status(403)
      .json({ success: false, message: "You cannot enroll members in this district" });
    return;
  }

  const district = districtId
    ? await prisma.district.findUnique({ where: { id: districtId } })
    : null;
  if (districtId && !district) {
    response.status(400).json({ success: false, message: "Selected district does not exist" });
    return;
  }

  const ownRegionIds =
    user.role === "REGIONAL_ADMIN" ? user.regionIds : await districtAdminOwnRegionIds(user);
  const resolvedRegion = resolveMemberRegionId(user, {
    districtRegionId: district?.regionId ?? null,
    explicitRegionId: parsed.data.regionId ?? null,
    existingRegionId: null,
    ownRegionIds,
  });
  if (resolvedRegion.issue) {
    return simpleFailure(response, "regionId", resolvedRegion.issue);
  }

  const duplicateController = await prisma.member.findUnique({
    where: { controllerId: parsed.data.controllerId },
  });
  if (duplicateController) {
    response
      .status(409)
      .json({ success: false, message: "This Controller ID is already enrolled" });
    return;
  }
  if (await memberGhanaCardConflict(parsed.data.ghanaCardId)) {
    response.status(409).json({ success: false, message: "This Ghana Card ID is already in use" });
    return;
  }
  if (parsed.data.spouse && (await spouseGhanaCardConflict(parsed.data.spouse.ghanaCardId))) {
    response
      .status(409)
      .json({ success: false, message: "The spouse Ghana Card ID is already in use" });
    return;
  }
  if (
    parsed.data.ghanaCardId &&
    parsed.data.spouse?.ghanaCardId &&
    parsed.data.ghanaCardId === parsed.data.spouse.ghanaCardId
  ) {
    response
      .status(400)
      .json({ success: false, message: "Member and spouse cannot use the same Ghana Card ID" });
    return;
  }

  const {
    spouse,
    beneficiaries,
    districtId: _districtId,
    regionId: _regionId,
    quickAdd: _quickAdd,
    ...memberData
  } = parsed.data;
  const createMember = () =>
    prisma.$transaction(async (transaction) => {
      const createdMember = await transaction.member.create({
        data: {
          ...memberData,
          districtId: districtId ?? null,
          regionId: resolvedRegion.regionId,
          createdById: user.id,
          spouseDeclarationStatus: spouse ? "HAS_SPOUSE" : "UNKNOWN",
          ...(spouse ? { spouse: { create: spouse } } : {}),
          beneficiaries: { create: beneficiaries },
        },
        include: memberInclude,
      });
      const changes = await relinkSpousesForMember(
        transaction,
        createdMember.id,
        createdMember.ghanaCardId,
      );
      if (createdMember.spouse) {
        const change = await reconcileSpouseLink(
          transaction,
          createdMember.spouse.id,
          createdMember.spouse.ghanaCardId,
          createdMember.id,
          undefined,
        );
        if (change) changes.push(change);
      }
      return { member: createdMember, linkChanges: changes };
    });
  let created: Awaited<ReturnType<typeof createMember>>;
  try {
    created = await createMember();
  } catch (error) {
    // The pre-checks above close the common case, but two concurrent requests enrolling the
    // same new controllerId/ghanaCardId/phone/email can both pass them and race on the DB's
    // unique index -- map that to the same clean 409 the pre-check would have given, rather
    // than an uncaught 500.
    const violatedField = uniqueViolationField(error);
    if (violatedField === null) throw error;
    response.status(409).json({
      success: false,
      message: `${uniqueFieldLabel(violatedField)} is already in use by another record`,
    });
    return;
  }
  const { member, linkChanges } = created;
  await auditLinkChanges(request, user, linkChanges);
  await recordAudit({
    request,
    actor: user,
    action: "MEMBER_ENROLLED",
    entityType: "MEMBER",
    entityId: member.id,
    description: `Enrolled ${member.fullName} (${member.controllerId})`,
    afterData: {
      controllerId: member.controllerId,
      fullName: member.fullName,
      school: member.school,
      status: member.status,
      districtId: member.districtId,
      spouseRecorded: Boolean(member.spouse),
      beneficiaryCount: member.beneficiaries.length,
    },
    regionId: member.regionId ?? undefined,
    districtId: member.districtId,
  });
  response.status(201).json({ success: true, data: member });
});

memberRouter.patch("/:id", async (request, response) => {
  const params = memberIdParamsSchema.safeParse(request.params);
  const body = updateMemberSchema.safeParse(request.body);
  if (!params.success) return validationFailure(response, params.error);
  if (!body.success) return validationFailure(response, body.error);

  const user = currentUser(response);
  const existing = await findAccessibleMember(params.data.id, user);
  if (!existing) {
    response.status(404).json({ success: false, message: "Member not found" });
    return;
  }
  // A DISTRICT_ADMIN cannot clear a member's district -- substitute this out before
  // body.data.districtId is read anywhere else below, since it feeds both the final Prisma
  // write and the districtRegionId computation passed into resolveMemberRegionId. If the null
  // reached resolveMemberRegionId unchanged, the resolver would see "no district" and take the
  // district-less branch (possibly forcing a region pick) even though the record being written
  // keeps its district -- the two would disagree with each other. No error here; this mirrors
  // the existing silent-override precedent on create rather than introducing new rejection UX.
  if (user.role === "DISTRICT_ADMIN" && body.data.districtId === null) {
    body.data.districtId = undefined;
  }
  if (body.data.districtId && !(await canAccessDistrict(user, body.data.districtId))) {
    response
      .status(403)
      .json({ success: false, message: "You cannot move this member to that district" });
    return;
  }
  let patchedDistrictRegionId: number | null | undefined;
  if (body.data.districtId) {
    const district = await prisma.district.findUnique({ where: { id: body.data.districtId } });
    if (!district) {
      response.status(400).json({ success: false, message: "Selected district does not exist" });
      return;
    }
    patchedDistrictRegionId = district.regionId;
  }
  if (body.data.controllerId && body.data.controllerId !== existing.controllerId) {
    const duplicate = await prisma.member.findUnique({
      where: { controllerId: body.data.controllerId },
    });
    if (duplicate) {
      response
        .status(409)
        .json({ success: false, message: "This Controller ID is already enrolled" });
      return;
    }
  }
  if (body.data.email && body.data.email !== existing.email) {
    const duplicateEmail = await prisma.member.findUnique({ where: { email: body.data.email } });
    if (duplicateEmail) {
      response
        .status(409)
        .json({ success: false, message: "This email is already in use by another membership" });
      return;
    }
  }
  if (await memberGhanaCardConflict(body.data.ghanaCardId, { memberId: existing.id })) {
    response.status(409).json({ success: false, message: "This Ghana Card ID is already in use" });
    return;
  }

  // Whenever this switches a member from TEACHING to NON_TEACHING, null out any stale
  // missingFromReport20At left over from before the switch -- reconcileReport20's activeMembers
  // query now excludes NON_TEACHING members entirely, so reappearedMemberIds can never reach
  // them again to clear it, and it would otherwise sit there permanently, correct-looking in the
  // UI (which suppresses the "unmatched" display for NON_TEACHING) but silently wrong in the
  // database. Diffs against `existing` (already fetched above) rather than reacting to the
  // payload alone, so a no-op re-save that merely repeats NON_TEACHING doesn't re-clear it
  // unnecessarily. This assumes the direct staff PATCH here is the only place employmentCategory
  // can ever change -- it is not present in memberDetailsChangeSchema (the member self-service
  // change-request field list) or the member self-onboarding schema; if either of those is ever
  // extended to include employmentCategory, this clearing logic needs to move or be duplicated.
  const wasTeaching = existing.employmentCategory === "TEACHING";
  const willBeNonTeaching = body.data.employmentCategory === "NON_TEACHING";
  const clearingUpdate = wasTeaching && willBeNonTeaching ? { missingFromReport20At: null } : {};

  // Category-conditional district/place-of-work rule, mirrored from createMemberSchema's
  // refinement -- this can't live in the Zod schema since it needs the *existing* record (a
  // patch that only changes phone shouldn't be forced to resupply a district it already has).
  const nextCategory = body.data.employmentCategory ?? existing.employmentCategory;
  if (nextCategory === "TEACHING" && !body.data.districtId && !existing.districtId) {
    return simpleFailure(response, "districtId", "Select a district");
  }
  // Mirrors createMemberSchema's beneficiaries.length < 1 refinement for TEACHING -- this PATCH
  // has no beneficiaries field at all (see updateMemberSchema), so a NON_TEACHING member with
  // zero beneficiaries switched to TEACHING here would otherwise silently keep violating the
  // same invariant creation enforces, with no way to satisfy it in this same request.
  if (nextCategory === "TEACHING" && existing.beneficiaries.length < 1) {
    return simpleFailure(
      response,
      "employmentCategory",
      "Add at least one beneficiary before switching this member to teaching staff",
    );
  }
  if (nextCategory === "NON_TEACHING") {
    const nextPlaceOfWork =
      body.data.placeOfWork !== undefined ? body.data.placeOfWork : existing.placeOfWork;
    if (!nextPlaceOfWork) {
      return simpleFailure(
        response,
        "placeOfWork",
        "Place of work is required for non-teaching staff",
      );
    }
  }
  // Switching to TEACHING clears a stale placeOfWork left over from a prior NON_TEACHING state.
  const placeOfWorkClearingUpdate = nextCategory === "TEACHING" ? { placeOfWork: null } : {};

  // Re-resolve regionId whenever anything that could change it is part of this patch -- otherwise
  // leave it untouched so an unrelated field edit (e.g. phone) doesn't silently touch it.
  let regionUpdate: { regionId: number | null } | Record<string, never> = {};
  if (
    body.data.districtId !== undefined ||
    body.data.employmentCategory !== undefined ||
    body.data.regionId !== undefined ||
    body.data.placeOfWork !== undefined
  ) {
    const ownRegionIds =
      user.role === "REGIONAL_ADMIN" ? user.regionIds : await districtAdminOwnRegionIds(user);
    const districtRegionId = body.data.districtId
      ? (patchedDistrictRegionId ?? null)
      : existing.districtId
        ? (existing.district?.regionId ?? null)
        : null;
    const resolvedRegion = resolveMemberRegionId(user, {
      districtRegionId,
      explicitRegionId: body.data.regionId ?? null,
      existingRegionId: existing.regionId ?? null,
      ownRegionIds,
    });
    if (resolvedRegion.issue) {
      return simpleFailure(response, "regionId", resolvedRegion.issue);
    }
    regionUpdate = { regionId: resolvedRegion.regionId };
  }

  const updateMember = () =>
    prisma.$transaction(async (transaction) => {
      const updated = await transaction.member.update({
        where: { id: existing.id },
        data: {
          ...body.data,
          ...(Object.prototype.hasOwnProperty.call(body.data, "phone") &&
          body.data.phone !== existing.phone
            ? { phoneVerifiedAt: null }
            : {}),
          ...clearingUpdate,
          ...placeOfWorkClearingUpdate,
          ...regionUpdate,
        },
        include: memberInclude,
      });
      const changes = Object.prototype.hasOwnProperty.call(body.data, "ghanaCardId")
        ? await relinkSpousesForMember(transaction, existing.id, updated.ghanaCardId)
        : [];
      return { member: updated, linkChanges: changes };
    });
  let updateResult: Awaited<ReturnType<typeof updateMember>>;
  try {
    updateResult = await updateMember();
  } catch (error) {
    // Same rationale as the POST / handler above -- the pre-checks close the common case, but
    // a concurrent request can still race on the unique index between the check and this write.
    const violatedField = uniqueViolationField(error);
    if (violatedField === null) throw error;
    response.status(409).json({
      success: false,
      message: `${uniqueFieldLabel(violatedField)} is already in use by another record`,
    });
    return;
  }
  const { member, linkChanges } = updateResult;
  await auditLinkChanges(request, user, linkChanges);
  await invalidateMemberAuth(member.id);
  await recordAudit({
    request,
    actor: user,
    action: "MEMBER_UPDATED",
    entityType: "MEMBER",
    entityId: member.id,
    description: `Updated ${member.fullName} (${member.controllerId})`,
    beforeData: {
      controllerId: existing.controllerId,
      fullName: existing.fullName,
      school: existing.school,
      districtId: existing.districtId,
      report20Matched: existing.report20Matched,
    },
    afterData: {
      controllerId: member.controllerId,
      fullName: member.fullName,
      school: member.school,
      districtId: member.districtId,
      report20Matched: member.report20Matched,
    },
    regionId: member.district?.regionId,
    districtId: member.districtId,
  });
  response.json({ success: true, data: member });
});

// Members log in with Controller ID + password, not staff-facing credentials — this is the "system
// user initiates the reset" path (see member-auth.routes.ts for the self-service email-based one).
// The password is generated here rather than typed by staff, since staff can't reasonably invent a
// secure password on a member's behalf; it's returned in the response exactly once for the caller
// to relay to the member, and never stored or logged in plaintext anywhere.
memberRouter.post(
  "/:id/password",
  authorizeRoles("SUPER_ADMIN", "NATIONAL_ADMIN", "REGIONAL_ADMIN"),
  async (request, response) => {
    const params = memberIdParamsSchema.safeParse(request.params);
    if (!params.success) return validationFailure(response, params.error);

    const user = currentUser(response);
    const existing = await findAccessibleMember(params.data.id, user);
    if (!existing) {
      response.status(404).json({ success: false, message: "Member not found" });
      return;
    }

    const password = generateTempPassword();
    await prisma.$transaction([
      prisma.member.update({
        where: { id: existing.id },
        data: { passwordHash: await hashMemberPassword(password) },
      }),
      prisma.memberSession.updateMany({
        where: { memberId: existing.id, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
    await recordAudit({
      request,
      actor: user,
      action: "MEMBER_PASSWORD_RESET",
      entityType: "MEMBER",
      entityId: existing.id,
      description: `Generated a new password for ${existing.fullName} (${existing.controllerId})`,
      regionId: existing.district?.regionId,
      districtId: existing.districtId,
    });
    response.json({
      success: true,
      password,
      message:
        "Password generated. Share it with the member through a secure channel — it will not be shown again.",
    });
  },
);

memberRouter.patch(
  "/:id/status",
  authorizeRoles("SUPER_ADMIN", "NATIONAL_ADMIN", "REGIONAL_ADMIN"),
  async (_request, response) => {
    response.status(410).json({
      success: false,
      message: "Use the approve, return, or remove workflow endpoint",
    });
  },
);

memberRouter.put("/:id/spouse", async (request, response) => {
  const params = memberIdParamsSchema.safeParse(request.params);
  const body = spouseSchema.safeParse(request.body);
  if (!params.success) return validationFailure(response, params.error);
  if (!body.success) return validationFailure(response, body.error);

  const member = await findAccessibleMember(params.data.id, currentUser(response));
  if (!member) {
    response.status(404).json({ success: false, message: "Member not found" });
    return;
  }
  if (await spouseGhanaCardConflict(body.data.ghanaCardId, { spouseId: member.spouse?.id })) {
    response.status(409).json({ success: false, message: "This Ghana Card ID is already in use" });
    return;
  }
  if (body.data.ghanaCardId && body.data.ghanaCardId === member.ghanaCardId) {
    response
      .status(400)
      .json({ success: false, message: "Member and spouse cannot use the same Ghana Card ID" });
    return;
  }

  const user = currentUser(response);
  const { spouse, linkChanges } = await prisma.$transaction(async (transaction) => {
    const saved = await transaction.spouse.upsert({
      where: { memberId: member.id },
      update: body.data,
      create: { ...body.data, memberId: member.id },
    });
    await transaction.member.update({
      where: { id: member.id },
      data: { spouseDeclarationStatus: "HAS_SPOUSE" },
    });
    // Pass the upserted row's own card, not body.data.ghanaCardId -- spouseSchema always
    // requires ghanaCardId to be present in the payload here (unlike a partial change-request
    // approval), but reading it off `saved` keeps this consistent with every other call site and
    // immune to that assumption ever changing.
    const change = await reconcileSpouseLink(
      transaction,
      saved.id,
      saved.ghanaCardId,
      member.id,
      member.spouse?.ghanaCardId,
    );
    return { spouse: saved, linkChanges: change ? [change] : [] };
  });
  await auditLinkChanges(request, user, linkChanges);
  await recordAudit({
    request,
    actor: user,
    action: member.spouse ? "SPOUSE_UPDATED" : "SPOUSE_ADDED",
    entityType: "SPOUSE",
    entityId: spouse.id,
    description: `${member.spouse ? "Updated" : "Added"} spouse for ${member.fullName}`,
    beforeData: member.spouse ? { fullName: member.spouse.fullName } : undefined,
    afterData: { fullName: spouse.fullName },
    regionId: member.district?.regionId,
    districtId: member.districtId,
  });
  response.json({ success: true, data: spouse });
});

memberRouter.delete("/:id/spouse", async (request, response) => {
  const params = memberIdParamsSchema.safeParse(request.params);
  if (!params.success) return validationFailure(response, params.error);
  const member = await findAccessibleMember(params.data.id, currentUser(response));
  if (!member) {
    response.status(404).json({ success: false, message: "Member not found" });
    return;
  }
  await prisma.$transaction([
    prisma.spouse.deleteMany({ where: { memberId: member.id } }),
    prisma.member.update({
      where: { id: member.id },
      data: { spouseDeclarationStatus: "UNKNOWN" },
    }),
  ]);
  await recordAudit({
    request,
    actor: currentUser(response),
    action: "SPOUSE_REMOVED",
    entityType: "SPOUSE",
    entityId: member.spouse?.id,
    description: `Removed spouse from ${member.fullName}`,
    beforeData: member.spouse ? { fullName: member.spouse.fullName } : undefined,
    regionId: member.district?.regionId,
    districtId: member.districtId,
  });
  response.status(204).send();
});

memberRouter.post("/:id/beneficiaries", async (request, response) => {
  const params = memberIdParamsSchema.safeParse(request.params);
  const body = beneficiarySchema.safeParse(request.body);
  if (!params.success) return validationFailure(response, params.error);
  if (!body.success) return validationFailure(response, body.error);
  const member = await findAccessibleMember(params.data.id, currentUser(response));
  if (!member) {
    response.status(404).json({ success: false, message: "Member not found" });
    return;
  }
  if (member.beneficiaries.length >= 10) {
    response
      .status(409)
      .json({ success: false, message: "A member cannot have more than 10 beneficiaries" });
    return;
  }
  const beneficiary = await prisma.beneficiary.create({
    data: { ...body.data, memberId: member.id },
  });
  await recordAudit({
    request,
    actor: currentUser(response),
    action: "BENEFICIARY_ADDED",
    entityType: "BENEFICIARY",
    entityId: beneficiary.id,
    description: `Added beneficiary for ${member.fullName}`,
    afterData: { fullName: beneficiary.fullName, relationship: beneficiary.relationship },
    regionId: member.district?.regionId,
    districtId: member.districtId,
  });
  response.status(201).json({ success: true, data: beneficiary });
});

memberRouter.patch("/:id/beneficiaries/:beneficiaryId", async (request, response) => {
  const params = beneficiaryIdParamsSchema.safeParse(request.params);
  const body = beneficiaryBaseSchema
    .partial()
    .refine((value) => Object.keys(value).length > 0)
    .safeParse(request.body);
  if (!params.success) return validationFailure(response, params.error);
  if (!body.success) return validationFailure(response, body.error);
  const member = await findAccessibleMember(params.data.id, currentUser(response));
  if (!member || !member.beneficiaries.some((item) => item.id === params.data.beneficiaryId)) {
    response.status(404).json({ success: false, message: "Beneficiary not found" });
    return;
  }
  const beneficiary = await prisma.beneficiary.update({
    where: { id: params.data.beneficiaryId },
    data: body.data,
  });
  const previous = member.beneficiaries.find((item) => item.id === params.data.beneficiaryId);
  await recordAudit({
    request,
    actor: currentUser(response),
    action: "BENEFICIARY_UPDATED",
    entityType: "BENEFICIARY",
    entityId: beneficiary.id,
    description: `Updated beneficiary for ${member.fullName}`,
    beforeData: previous
      ? { fullName: previous.fullName, relationship: previous.relationship }
      : undefined,
    afterData: { fullName: beneficiary.fullName, relationship: beneficiary.relationship },
    regionId: member.district?.regionId,
    districtId: member.districtId,
  });
  response.json({ success: true, data: beneficiary });
});

memberRouter.delete("/:id/beneficiaries/:beneficiaryId", async (request, response) => {
  const params = beneficiaryIdParamsSchema.safeParse(request.params);
  if (!params.success) return validationFailure(response, params.error);
  const member = await findAccessibleMember(params.data.id, currentUser(response));
  if (!member || !member.beneficiaries.some((item) => item.id === params.data.beneficiaryId)) {
    response.status(404).json({ success: false, message: "Beneficiary not found" });
    return;
  }
  if (member.beneficiaries.length === 1) {
    response
      .status(409)
      .json({ success: false, message: "A member must retain at least one beneficiary" });
    return;
  }
  const beneficiary = member.beneficiaries.find((item) => item.id === params.data.beneficiaryId);
  await prisma.beneficiary.delete({ where: { id: params.data.beneficiaryId } });
  await recordAudit({
    request,
    actor: currentUser(response),
    action: "BENEFICIARY_REMOVED",
    entityType: "BENEFICIARY",
    entityId: params.data.beneficiaryId,
    description: `Removed beneficiary from ${member.fullName}`,
    beforeData: beneficiary
      ? { fullName: beneficiary.fullName, relationship: beneficiary.relationship }
      : undefined,
    regionId: member.district?.regionId,
    districtId: member.districtId,
  });
  response.status(204).send();
});
