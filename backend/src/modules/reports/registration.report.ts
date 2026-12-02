import { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../lib/prisma.js";
import type { AuthenticatedUser } from "../../middleware/authenticate.js";
import { memberScope } from "../members/member.access.js";

const SELF_SIGNUP = { action: "MEMBER_ACCOUNT_SETUP", entityType: "MEMBER" };

export async function selfSignupDates(memberIds: number[]) {
  if (!memberIds.length) return new Map<string | null, Date | null>();
  const events = await prisma.auditLog.groupBy({
    by: ["entityId"],
    where: { ...SELF_SIGNUP, entityId: { in: memberIds.map(String) } },
    _min: { createdAt: true },
  });
  return new Map(events.map((event) => [event.entityId, event._min.createdAt]));
}

export type RegisteredMemberRow = {
  id: number;
  fullName: string;
  controllerId: string;
  district: string;
  region: string;
  completedAt: Date;
};

export type RegistrationCursor = Pick<RegisteredMemberRow, "id" | "completedAt">;

export function registeredMemberBatch(
  user: AuthenticatedUser,
  cursor?: RegistrationCursor,
  limit = 1_000,
) {
  // Translate the same member scope used by the roster. Empty scopes must remain
  // restrictive; ANY(empty array) matches no members, never the entire database.
  const scope = memberScope(user);
  const district = scope.districtId;
  const region = scope.regionId;
  const scopeSql =
    district !== undefined
      ? typeof district === "number"
        ? Prisma.sql`m.district_id = ${district}`
        : Prisma.sql`m.district_id = ANY(${district.in}::int[])`
      : region !== undefined
        ? typeof region === "number"
          ? Prisma.sql`m.region_id = ${region}`
          : Prisma.sql`m.region_id = ANY(${region.in}::int[])`
        : Prisma.sql`TRUE`;
  const after = cursor
    ? Prisma.sql`AND (signup.created_at, m.id) < (${cursor.completedAt}, ${cursor.id})`
    : Prisma.empty;

  return prisma.$queryRaw<RegisteredMemberRow[]>(Prisma.sql`
    SELECT m.id, m.full_name AS "fullName", m.controller_id AS "controllerId",
           COALESCE(d.name, 'Unassigned') AS district,
           COALESCE(r.name, dr.name, 'Unassigned') AS region,
           signup.created_at AS "completedAt"
    FROM members m
    JOIN LATERAL (
      SELECT a.created_at FROM audit_logs a
      WHERE a.action = ${SELF_SIGNUP.action} AND a.entity_type = ${SELF_SIGNUP.entityType}
        AND a.entity_id = m.id::text
      ORDER BY a.created_at ASC LIMIT 1
    ) signup ON TRUE
    LEFT JOIN districts d ON d.id = m.district_id
    LEFT JOIN regions r ON r.id = m.region_id
    LEFT JOIN regions dr ON dr.id = d.region_id
    WHERE ${scopeSql} ${after}
    ORDER BY signup.created_at DESC, m.id DESC
    LIMIT ${limit}
  `);
}
