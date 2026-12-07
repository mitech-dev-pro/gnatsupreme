export const RELATIONSHIPS = ["CHILD", "HUSBAND", "WIFE", "PARENT", "BROTHER", "SISTER", "OTHER"];
export const REMOVAL_REASONS = ["DEATH", "DISABILITY", "RETIREMENT", "RESIGNATION", "OTHER"];
export const ELEVATED_ROLES = ["SUPER_ADMIN", "NATIONAL_ADMIN", "REGIONAL_ADMIN"];
export const inputClasses =
  "w-full rounded-lg border border-border-default bg-text-on-action px-3 py-2 text-[12.5px] transition focus:border-action-primary focus:shadow-focus-soft focus:outline-none";
export const labelClasses = "mb-1 block text-[11px] font-bold text-text-strong";
export type Beneficiary = {
  id: number;
  fullName: string;
  relationship: string;
  dateOfBirth: string | null;
  trusteeName: string | null;
  trusteeGhanaCardId: string | null;
};
export type Spouse = {
  fullName: string;
  ghanaCardId: string | null;
  linkedMember: { id: number; controllerId: string; fullName: string } | null;
};
export type MemberDetailData = {
  id: number;
  controllerId: string;
  fullName: string;
  ghanaCardId: string | null;
  phone: string | null;
  phoneVerifiedAt: string | null;
  email: string | null;
  school: string;
  status: string;
  employmentCategory: "TEACHING" | "NON_TEACHING";
  gender: "MALE" | "FEMALE" | null;
  placeOfWork: string | null;
  report20Matched: boolean;
  missingFromReport20At: string | null;
  createdAt: string;
  district: {
    id: number;
    name: string;
    region: { id: number; name: string };
  } | null;
  // Only meaningful when there's no district -- see Member.regionId in schema.prisma.
  region: { id: number; name: string } | null;
  spouse: Spouse | null;
  // The reciprocal side of spouse.linkedMember -- every Spouse row elsewhere (under a DIFFERENT
  // member) whose Ghana Card ID matched this member's own card. Empty for most members; when
  // populated, this member is independently enrolled AND someone else has declared them as their
  // spouse.
  linkedAsSpouseOf: {
    id: number;
    fullName: string;
    // null until the declared member (this member) responds -- see
    // POST /member-portal/spouse-link/:spouseId/confirm.
    linkConfirmation: "CONFIRMED" | "DECLINED" | null;
    member: { id: number; controllerId: string; fullName: string };
  }[];
  beneficiaries: Beneficiary[];
  createdBy: { id: number; fullName: string } | null;
};
export type WorkflowEvent = {
  id: number;
  action: string;
  fromStatus: string;
  toStatus: string;
  reason: string | null;
  note: string | null;
  createdAt: string;
  // Null for a system-triggered event with no human actor -- e.g. the automated Report 20
  // reconciliation job that marks a member inactive (report20.service.ts writes
  // performedById: null for that transition).
  performedBy: { id: number; fullName: string; role: string } | null;
};
export function formatDate(iso: string | null) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}
export function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="member-data-field">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}
