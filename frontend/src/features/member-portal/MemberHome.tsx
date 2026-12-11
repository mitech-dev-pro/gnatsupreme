import { ChangePasswordForm } from "./ChangePasswordForm";
import MemberChangeRequests from "./MemberChangeRequests";
import MemberNotifications from "./MemberNotifications";
import ConfirmationPanel from "@/components/ui/ConfirmationPanel";
import api from "@/lib/api";
import { formatCurrency } from "@/lib/currency";
import { getApiError } from "@/lib/errorExtract";
import { useMemberAuth } from "@/lib/MemberAuthContext";
import { useOrganizationSettings } from "@/lib/OrganizationSettingsContext";
import { isMinor } from "@/lib/utils";
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { BeneficiaryForm } from "./BeneficiaryForm";
import { MemberDetailsForm } from "./MemberDetailsForm";
import { MemberEmailForm } from "./MemberEmailForm";
import { MemberPhoneForm } from "./MemberPhoneForm";
import {
  type Beneficiary,
  BENEFIT_LABELS,
  type BenefitPlan,
  type ChangeRequest,
  formatDate,
  type MemberPortalSection,
  type MemberProfile,
  type ProfileCompletion,
} from "./MemberHome.shared";
import { SpouseForm } from "./SpouseForm";
export default function MemberHome({ section = "profile" }: { section?: MemberPortalSection }) {
  const { settings } = useOrganizationSettings();
  useMemberAuth();
  const [profile, setProfile] = useState<MemberProfile | null>(null);
  const [benefitPlan, setBenefitPlan] = useState<BenefitPlan>(null);
  const [profileCompletion, setProfileCompletion] = useState<ProfileCompletion | null>(null);
  const [loading, setLoading] = useState(true);
  const [requests, setRequests] = useState<ChangeRequest[]>([]);
  const requestsAbort = useRef<AbortController | null>(null);
  const [requestsLoading, setRequestsLoading] = useState(true);
  const [requestsError, setRequestsError] = useState("");
  const [editingProfile, setEditingProfile] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const [editingEmail, setEditingEmail] = useState(false);
  const [emailSaved, setEmailSaved] = useState(false);
  const [editingPhone, setEditingPhone] = useState(false);
  const [phoneSaved, setPhoneSaved] = useState(false);
  const [editingSpouse, setEditingSpouse] = useState(false);
  const [addingBeneficiary, setAddingBeneficiary] = useState(false);
  const [editingBeneficiaryId, setEditingBeneficiaryId] = useState<number | null>(null);
  const [removeError, setRemoveError] = useState("");
  const [removingId, setRemovingId] = useState<number | null>(null);
  const [beneficiaryToRemove, setBeneficiaryToRemove] = useState<Beneficiary | null>(null);
  const [requestComposer, setRequestComposer] = useState<
    "MEMBER_DETAILS" | "SPOUSE" | "BENEFICIARY_ADD" | null
  >(null);
  // Endorsements consolidates the old separate "My Covered lives" page as a sub-tab here,
  // rather than a 5th sidebar item.
  // Lets "My Household" (MemberPortalLayout's secondary nav) deep-link straight into this
  // sub-tab -- otherwise a user only discovers it exists by already being on this page.
  const [searchParams] = useSearchParams();
  const [endorsementsTab, setEndorsementsTab] = useState<"requests" | "household">(
    searchParams.get("tab") === "household" ? "household" : "requests",
  );
  const [completionBusy, setCompletionBusy] = useState(false);
  const [completionError, setCompletionError] = useState("");
  const [spouseLinkBusyId, setSpouseLinkBusyId] = useState<number | null>(null);
  const [spouseLinkError, setSpouseLinkError] = useState("");

  const loadProfile = async () => {
    const res = await api.get("/member-portal/profile");
    setProfile(res.data.data.member);
    setBenefitPlan(res.data.data.benefitPlan);
    setProfileCompletion(res.data.data.profileCompletion);
  };

  const loadRequests = async () => {
    requestsAbort.current?.abort();
    const controller = new AbortController();
    requestsAbort.current = controller;
    setRequestsLoading(true);
    setRequestsError("");
    try {
      const res = await api.get("/member-portal/change-requests", { signal: controller.signal });
      if (controller.signal.aborted) return;
      setRequests(res.data.data);
    } catch {
      if (!controller.signal.aborted)
        setRequestsError("Requests could not be refreshed. Try again.");
    } finally {
      if (!controller.signal.aborted) setRequestsLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadProfile();
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    void loadRequests();
    return () => {
      cancelled = true;
      requestsAbort.current?.abort();
    };
  }, []);

  const afterRequestSubmitted = async () => {
    await Promise.allSettled([loadRequests(), loadProfile()]);
  };

  const finishComposedRequest = async () => {
    await Promise.allSettled([loadRequests(), loadProfile()]);
    setRequestComposer(null);
  };

  const dismissCompletionPrompt = async () => {
    setCompletionBusy(true);
    setCompletionError("");
    try {
      await api.patch("/member-portal/profile-completion/dismiss");
      setProfileCompletion((current) =>
        current ? { ...current, showExpandedPrompt: false } : current,
      );
    } catch (error: unknown) {
      setCompletionError(getApiError(error)?.message || "Unable to save this preference.");
    } finally {
      setCompletionBusy(false);
    }
  };

  const respondToSpouseLink = async (spouseId: number, accept: boolean) => {
    setSpouseLinkBusyId(spouseId);
    setSpouseLinkError("");
    try {
      await api.post(`/member-portal/spouse-link/${spouseId}/confirm`, { accept });
      await loadProfile();
    } catch (error: unknown) {
      setSpouseLinkError(getApiError(error)?.message || "Unable to save your response.");
    } finally {
      setSpouseLinkBusyId(null);
    }
  };

  const declareNoSpouse = async () => {
    setCompletionBusy(true);
    setCompletionError("");
    try {
      await api.patch("/member-portal/profile-completion/spouse-declaration", {
        hasSpouse: false,
      });
      await loadProfile();
    } catch (error: unknown) {
      setCompletionError(getApiError(error)?.message || "Unable to save your spouse declaration.");
    } finally {
      setCompletionBusy(false);
    }
  };

  const removeBeneficiary = async (beneficiary: Beneficiary) => {
    setRemovingId(beneficiary.id);
    setRemoveError("");
    try {
      await api.post("/member-portal/change-requests", {
        type: "BENEFICIARY_REMOVE",
        targetBeneficiaryId: beneficiary.id,
      });
      await loadRequests();
      setBeneficiaryToRemove(null);
    } catch (err: unknown) {
      setRemoveError(getApiError(err)?.message || "Unable to submit this request.");
    } finally {
      setRemovingId(null);
    }
  };

  const pendingFor = (type: ChangeRequest["type"], targetBeneficiaryId: number | null = null) =>
    requests.find(
      (r) =>
        r.status === "PENDING" && r.type === type && r.targetBeneficiaryId === targetBeneficiaryId,
    );

  const spousePending = pendingFor("SPOUSE");
  const profilePending = pendingFor("MEMBER_DETAILS");

  return (
    <div>
      {loading ? (
        <div className="rounded-2xl border border-border-default bg-white p-6 text-[13px] text-text-muted">
          Loading your profile…
        </div>
      ) : profile ? (
        <div
          className={`grid grid-cols-1 gap-4 md:grid-cols-2 xl:gap-5 ${section === "requests" && endorsementsTab === "household" ? "lg:grid-cols-[minmax(280px,0.8fr)_minmax(0,1.4fr)]" : ""}`}
        >
          {section === "profile" && (
            <>
              <section
                className="overflow-hidden rounded-2xl border border-border-default bg-(--surface-raised) md:col-span-2"
                aria-labelledby="coverage-summary-title"
              >
                <div
                  className="flex flex-col gap-5 px-5 py-5 text-white sm:px-6"
                  style={{ backgroundColor: settings.primaryColor }}
                >
                  <div>
                    <div className="mb-2 flex items-center gap-2">
                      <span className="rounded-full bg-white/14 px-2.5 py-1 text-[10.5px] font-bold uppercase tracking-wide">
                        {profile.status}
                      </span>
                      <span className="text-[11px] text-white/65">Membership coverage</span>
                    </div>
                    <h2 id="coverage-summary-title" className="text-[19px] font-extrabold">
                      My cover is{" "}
                      {profile.status === "ACTIVE" ? "active" : profile.status.toLowerCase()}
                    </h2>
                    <p className="mt-1 max-w-[60ch] text-[12px] leading-relaxed text-white/72">
                      {profile.school} ·{" "}
                      {profile.district
                        ? `${profile.district.name}, ${profile.district.region.name}`
                        : "District not yet assigned"}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border-default px-5 py-3 text-[11.5px] text-text-muted">
                  <span>
                    {settings.memberIdLabel}:{" "}
                    <strong className="text-text-strong">{profile.controllerId}</strong>
                  </span>
                  {benefitPlan && (
                    <span>Plan effective {formatDate(benefitPlan.effectiveFrom)}</span>
                  )}
                  <Link
                    to="/member/coverage"
                    className="ml-auto font-bold text-action-primary no-underline hover:underline"
                  >
                    View coverage
                  </Link>
                </div>
              </section>

              <section
                className="overflow-hidden rounded-2xl border border-border-default bg-(--surface-raised) md:col-span-2"
                aria-labelledby="covered-lives-summary-title"
              >
                <div className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                  <div>
                    <h2
                      id="covered-lives-summary-title"
                      className="text-[15px] font-bold text-text-strong"
                    >
                      Covered lives
                    </h2>
                    <p className="mt-1 text-[11.5px] text-text-muted">
                      {profile.spouse
                        ? `Spouse: ${profile.spouse.fullName}`
                        : "No spouse on record"}
                      {" · "}
                      {profile.beneficiaries.length}{" "}
                      {profile.beneficiaries.length === 1 ? "beneficiary" : "beneficiaries"}
                    </p>
                  </div>
                  <Link
                    to="/member/requests?tab=household"
                    className="shrink-0 rounded-lg bg-action-primary px-4 py-2.5 text-center text-[12px] font-bold text-white no-underline"
                  >
                    View covered lives
                  </Link>
                </div>
              </section>

              {profile.linkedAsSpouseOf.length > 0 && (
                <section
                  className="overflow-hidden rounded-2xl border border-border-default bg-(--surface-raised) md:col-span-2"
                  aria-labelledby="spouse-link-title"
                >
                  <header className="border-b border-border-default bg-warning-soft px-5 py-5 sm:px-6">
                    <div className="mb-2 flex items-center gap-2 text-[10.5px] font-bold uppercase tracking-[0.07em] text-warning">
                      <span
                        aria-hidden="true"
                        className="grid size-5 place-items-center rounded-full bg-(--surface-raised)"
                      >
                        !
                      </span>
                      Spouse check
                    </div>
                    <h2
                      id="spouse-link-title"
                      className="text-[17px] font-extrabold text-text-strong"
                    >
                      Someone has declared you as their spouse
                    </h2>
                  </header>
                  {spouseLinkError && (
                    <p
                      role="alert"
                      className="mx-5 mt-4 rounded-lg bg-danger-soft px-3 py-2 text-[11.5px] font-semibold text-danger sm:mx-6"
                    >
                      {spouseLinkError}
                    </p>
                  )}
                  <ul className="divide-y divide-border-default">
                    {profile.linkedAsSpouseOf.map((link) => (
                      <li
                        key={link.id}
                        className="flex flex-col gap-3 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6"
                      >
                        <p className="text-[12.5px] text-ink">
                          <strong>{link.member.fullName}</strong> ({link.member.controllerId}) has
                          recorded you as their spouse. Is this correct?
                        </p>
                        <div className="flex shrink-0 gap-2">
                          <button
                            type="button"
                            disabled={spouseLinkBusyId === link.id}
                            onClick={() => void respondToSpouseLink(link.id, true)}
                            className="min-h-9 rounded-lg bg-action-primary px-3.5 text-[12px] font-bold text-white disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            {spouseLinkBusyId === link.id ? "Saving…" : "Yes, that's correct"}
                          </button>
                          <button
                            type="button"
                            disabled={spouseLinkBusyId === link.id}
                            onClick={() => void respondToSpouseLink(link.id, false)}
                            className="min-h-9 rounded-lg border border-border-default px-3.5 text-[12px] font-semibold text-text-strong disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            Not me
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {profileCompletion && !profileCompletion.complete && (
                <section
                  className="overflow-hidden rounded-2xl border border-border-default bg-(--surface-raised) md:col-span-2"
                  aria-labelledby="profile-completion-title"
                >
                  {profileCompletion.showExpandedPrompt ? (
                    <>
                      <header className="flex flex-col gap-4 border-b border-border-default bg-warning-soft px-5 py-5 sm:flex-row sm:items-start sm:justify-between sm:px-6">
                        <div className="max-w-[70ch]">
                          <div className="mb-2 flex items-center gap-2 text-[10.5px] font-bold uppercase tracking-[0.07em] text-warning">
                            <span
                              aria-hidden="true"
                              className="grid size-5 place-items-center rounded-full bg-(--surface-raised)"
                            >
                              !
                            </span>
                            Profile check
                          </div>
                          <h2
                            id="profile-completion-title"
                            className="text-[17px] font-extrabold text-text-strong"
                          >
                            Complete your membership details
                          </h2>
                          <p className="mt-1 text-[11.5px] leading-relaxed text-text-muted">
                            Report 20 does not contain every detail needed for your membership.
                            Submit the missing information below; you can continue using the portal
                            while your district reviews it.
                          </p>
                        </div>
                        <div className="min-w-32 shrink-0">
                          <div className="flex items-center justify-between text-[10.5px] font-bold text-text-muted">
                            <span>Profile progress</span>
                            <span>{profileCompletion.percentage}%</span>
                          </div>
                          <div
                            className="mt-2 h-2 overflow-hidden rounded-full bg-(--surface-raised)"
                            role="progressbar"
                            aria-label="Profile completion"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={profileCompletion.percentage}
                          >
                            <span
                              className="block h-full rounded-full bg-action-primary"
                              style={{
                                width: `${profileCompletion.percentage}%`,
                              }}
                            />
                          </div>
                        </div>
                      </header>
                      <ul className="divide-y divide-border-default">
                        {profileCompletion.items.map((item) => (
                          <li
                            key={item.key}
                            className="flex flex-col gap-3 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6"
                          >
                            <div className="flex min-w-0 items-center gap-3">
                              <span
                                aria-hidden="true"
                                className={`grid size-7 shrink-0 place-items-center rounded-full text-[11px] font-extrabold ${item.status === "COMPLETE" ? "bg-success-soft text-success" : item.status === "PENDING" ? "bg-warning-soft text-warning" : "bg-surface-subtle text-text-muted"}`}
                              >
                                {item.status === "COMPLETE"
                                  ? "✓"
                                  : item.status === "PENDING"
                                    ? "…"
                                    : "•"}
                              </span>
                              <span>
                                <strong className="block text-[12.5px] text-text-strong">
                                  {item.label}
                                </strong>
                                <small className="mt-0.5 block text-[10.5px] text-text-muted">
                                  {item.status === "COMPLETE"
                                    ? "Recorded"
                                    : item.status === "PENDING"
                                      ? "Submitted and awaiting district review"
                                      : "Information needed"}
                                </small>
                              </span>
                            </div>
                            {item.status === "MISSING" && (
                              <div className="flex shrink-0 flex-wrap gap-2">
                                {item.key === "ghanaCardId" && (
                                  <button
                                    type="button"
                                    onClick={() => setRequestComposer("MEMBER_DETAILS")}
                                    className="min-h-9 rounded-lg bg-action-primary px-3 text-[11px] font-bold text-white"
                                  >
                                    Add personal details
                                  </button>
                                )}
                                {item.key === "spouse" && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => setRequestComposer("SPOUSE")}
                                      className="min-h-9 rounded-lg bg-action-primary px-3 text-[11px] font-bold text-white"
                                    >
                                      Add spouse
                                    </button>
                                    <button
                                      type="button"
                                      disabled={completionBusy}
                                      onClick={() => void declareNoSpouse()}
                                      className="min-h-9 rounded-lg border border-border-default px-3 text-[11px] font-bold text-(--brand-primary) disabled:opacity-55"
                                    >
                                      I have no spouse
                                    </button>
                                  </>
                                )}
                                {item.key === "beneficiary" && (
                                  <button
                                    type="button"
                                    onClick={() => setRequestComposer("BENEFICIARY_ADD")}
                                    className="min-h-9 rounded-lg bg-action-primary px-3 text-[11px] font-bold text-white"
                                  >
                                    Add beneficiary
                                  </button>
                                )}
                              </div>
                            )}
                          </li>
                        ))}
                      </ul>
                      {completionError && (
                        <p
                          role="alert"
                          className="mx-5 mt-4 rounded-lg bg-danger-soft px-3 py-2 text-[11.5px] font-semibold text-danger sm:mx-6"
                        >
                          {completionError}
                        </p>
                      )}
                      {requestComposer === "MEMBER_DETAILS" && (
                        <MemberDetailsForm
                          profile={profile}
                          onClose={() => setRequestComposer(null)}
                          onSubmitted={finishComposedRequest}
                        />
                      )}
                      {requestComposer === "SPOUSE" && (
                        <div className="border-t border-border-default px-5 pb-5 sm:px-6">
                          <SpouseForm
                            spouse={profile.spouse}
                            onClose={() => setRequestComposer(null)}
                            onSubmitted={finishComposedRequest}
                          />
                        </div>
                      )}
                      {requestComposer === "BENEFICIARY_ADD" && (
                        <div className="border-t border-border-default px-5 pb-5 sm:px-6">
                          <BeneficiaryForm
                            beneficiary={null}
                            onClose={() => setRequestComposer(null)}
                            onSubmitted={finishComposedRequest}
                          />
                        </div>
                      )}
                      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border-default px-5 py-3 sm:px-6">
                        <p className="text-[10.5px] text-text-muted">
                          Approved changes will appear here automatically.
                        </p>
                        <button
                          type="button"
                          disabled={completionBusy}
                          onClick={() => void dismissCompletionPrompt()}
                          className="min-h-8 text-[11px] font-bold text-text-muted hover:text-(--brand-primary) disabled:opacity-55"
                        >
                          Remind me later
                        </button>
                      </footer>
                    </>
                  ) : (
                    <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                      <div>
                        <h2
                          id="profile-completion-title"
                          className="text-[13px] font-bold text-text-strong"
                        >
                          Your profile is {profileCompletion.percentage}% complete
                        </h2>
                        <p className="mt-0.5 text-[10.5px] text-text-muted">
                          {
                            profileCompletion.items.filter((item) => item.status === "MISSING")
                              .length
                          }{" "}
                          details needed,{" "}
                          {
                            profileCompletion.items.filter((item) => item.status === "PENDING")
                              .length
                          }{" "}
                          awaiting review
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setProfileCompletion((current) =>
                            current ? { ...current, showExpandedPrompt: true } : current,
                          )
                        }
                        className="min-h-9 rounded-lg border border-border-default px-3 text-[11px] font-bold text-(--brand-primary) hover:bg-surface-subtle"
                      >
                        Review missing details
                      </button>
                    </div>
                  )}
                </section>
              )}

              <section
                className="overflow-hidden rounded-2xl border border-border-default bg-(--surface-raised) md:col-span-2"
                aria-labelledby="member-profile-title"
              >
                <div className="flex flex-col gap-4 border-b border-border-default bg-surface-subtle px-5 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                  <div className="flex min-w-0 items-center gap-4">
                    <span
                      className="grid size-14 shrink-0 place-items-center rounded-full text-[16px] font-extrabold text-white"
                      style={{ backgroundColor: settings.primaryColor }}
                    >
                      {profile.fullName
                        .split(/\s+/)
                        .slice(0, 2)
                        .map((part) => part[0])
                        .join("")}
                    </span>
                    <div className="min-w-0">
                      <div className="mb-1 flex flex-wrap items-center gap-2">
                        <h2
                          id="member-profile-title"
                          className="truncate text-[18px] font-extrabold text-text-strong"
                        >
                          {profile.fullName}
                        </h2>
                        <span className="rounded-full bg-success-soft px-2 py-0.5 text-[9.5px] font-bold uppercase tracking-wide text-success">
                          {profile.status}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-text-muted">
                        {settings.memberIdLabel} {profile.controllerId}
                      </p>
                    </div>
                  </div>
                  {!editingProfile &&
                    (profilePending ? (
                      <span className="rounded-full bg-warning-soft px-3 py-1.5 text-[10.5px] font-bold text-warning">
                        Update awaiting review
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setEditingProfile(true)}
                        className="min-h-10 shrink-0 rounded-lg bg-action-primary px-4 text-[12px] font-bold text-white"
                      >
                        Request an update
                      </button>
                    ))}
                </div>

                <div className="grid lg:grid-cols-[1.25fr_0.75fr]">
                  <div className="px-5 py-5 sm:px-6 lg:border-r lg:border-border-default">
                    <h3 className="text-[11px] font-bold uppercase tracking-[0.08em] text-text-muted">
                      Personal and contact details
                    </h3>
                    <dl className="mt-3 divide-y divide-border-default">
                      {[
                        ["Full legal name", profile.fullName],
                        ["Ghana Card ID", profile.ghanaCardId ?? "Not provided"],
                      ].map(([label, value]) => (
                        <div key={label} className="grid gap-1 py-3 sm:grid-cols-[150px_1fr]">
                          <dt className="text-[11.5px] text-text-muted">{label}</dt>
                          <dd className="wrap-wrap-break-word text-[12.5px] font-semibold text-ink">
                            {value}
                          </dd>
                        </div>
                      ))}
                      <div className="grid gap-1 py-3 sm:grid-cols-[150px_1fr]">
                        <dt className="text-[11.5px] text-text-muted">Phone number</dt>
                        <dd className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] font-semibold text-ink">
                          <span className="wrap-anywhere">{profile.phone ?? "Not provided"}</span>
                          {profile.phoneVerifiedAt && (
                            <span className="rounded-full bg-success-soft px-2 py-0.5 text-[9px] font-bold text-success">
                              Verified
                            </span>
                          )}
                          {!editingPhone && (
                            <button
                              type="button"
                              onClick={() => {
                                setPhoneSaved(false);
                                setEditingPhone(true);
                              }}
                              className="text-xs font-bold text-action-primary underline-offset-2 hover:underline"
                            >
                              {profile.phone ? "Change" : "Add phone"}
                            </button>
                          )}
                          {phoneSaved && !editingPhone && (
                            <span
                              role="status"
                              className="rounded-full bg-success-soft px-2 py-0.5 text-[9px] font-bold text-success"
                            >
                              Updated
                            </span>
                          )}
                        </dd>
                      </div>
                      <div className="grid gap-1 py-3 sm:grid-cols-[150px_1fr]">
                        <dt className="text-[11.5px] text-text-muted">Email address</dt>
                        <dd className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] font-semibold text-ink">
                          <span className="wrap-anywhere">{profile.email ?? "Not provided"}</span>
                          {!editingEmail && (
                            <button
                              type="button"
                              onClick={() => {
                                setEmailSaved(false);
                                setEditingEmail(true);
                              }}
                              className="text-xs font-bold text-action-primary underline-offset-2 hover:underline"
                            >
                              {profile.email ? "Change" : "Add email"}
                            </button>
                          )}
                          {emailSaved && !editingEmail && (
                            <span
                              role="status"
                              className="rounded-full bg-success-soft px-2 py-0.5 text-[9px] font-bold text-success"
                            >
                              Updated
                            </span>
                          )}
                        </dd>
                      </div>
                    </dl>
                    <p className="mt-1 text-[10.5px] text-text-muted">
                      Your phone number and email update right away and do not need approval.
                    </p>
                  </div>
                  <div className="px-5 py-5 sm:px-6">
                    <h3 className="text-[11px] font-bold uppercase tracking-[0.08em] text-text-muted">
                      Membership context
                    </h3>
                    <dl className="mt-3 divide-y divide-border-default">
                      {[
                        ["School or institution", profile.school],
                        [settings.subRegionLabel, profile.district?.name ?? "Not yet assigned"],
                        ["Region", profile.district?.region.name ?? "Not yet assigned"],
                        [
                          settings.reconciliationSource,
                          profile.report20Matched ? "Matched" : "Needs review",
                        ],
                      ].map(([label, value]) => (
                        <div key={label} className="py-3">
                          <dt className="text-[10.5px] text-text-muted">{label}</dt>
                          <dd className="mt-0.5 text-[12.5px] font-semibold text-ink">{value}</dd>
                        </div>
                      ))}
                    </dl>
                    <p className="mt-3 rounded-lg bg-info-soft px-3 py-2 text-[10.5px] leading-relaxed text-text-muted">
                      Changes to these records are reviewed before they become active.
                    </p>
                  </div>
                </div>
                {editingEmail && (
                  <MemberEmailForm
                    currentEmail={profile.email}
                    onClose={() => setEditingEmail(false)}
                    onSaved={(email) => {
                      setProfile((current) => (current ? { ...current, email } : current));
                      setEmailSaved(true);
                    }}
                  />
                )}
                {editingPhone && (
                  <MemberPhoneForm
                    currentPhone={profile.phone}
                    onClose={() => setEditingPhone(false)}
                    onSaved={(phone) => {
                      setProfile((current) =>
                        current ? { ...current, phone, phoneVerifiedAt: null } : current,
                      );
                      setPhoneSaved(true);
                    }}
                  />
                )}
                {editingProfile && (
                  <MemberDetailsForm
                    profile={profile}
                    onClose={() => setEditingProfile(false)}
                    onSubmitted={afterRequestSubmitted}
                  />
                )}
              </section>

              <section
                className="overflow-hidden rounded-2xl border border-border-default bg-(--surface-raised) p-5 md:col-span-2"
                aria-labelledby="account-security-title"
              >
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h2 id="account-security-title" className="text-lg font-bold text-text-strong">
                      Account security
                    </h2>
                    <p className="mt-0.5 text-xs text-text-muted">
                      Change the password you use to sign in to this portal.
                    </p>
                  </div>
                  {!changingPassword && (
                    <button
                      type="button"
                      onClick={() => setChangingPassword(true)}
                      className="min-h-9 shrink-0 rounded-lg border border-border-default px-3 text-xs font-semibold text-action-primary hover:bg-surface-subtle"
                    >
                      Change password
                    </button>
                  )}
                </div>
                {changingPassword && (
                  <ChangePasswordForm onClose={() => setChangingPassword(false)} />
                )}
              </section>
            </>
          )}

          {section === "requests" && (
            <div
              className="flex gap-1 rounded-lg bg-surface-subtle p-1 md:col-span-2"
              role="tablist"
              aria-label="Endorsements"
            >
              <button
                type="button"
                role="tab"
                aria-selected={endorsementsTab === "requests"}
                onClick={() => setEndorsementsTab("requests")}
                className={`min-h-9 flex-1 rounded-lg px-3 text-[11.5px] font-bold transition focus:outline-none focus-visible:shadow-focus ${endorsementsTab === "requests" ? "bg-(--surface-raised) text-(--brand-primary) shadow-inset-panel" : "text-text-muted hover:text-ink"}`}
              >
                Requests history
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={endorsementsTab === "household"}
                onClick={() => setEndorsementsTab("household")}
                className={`min-h-9 flex-1 rounded-lg px-3 text-[11.5px] font-bold transition focus:outline-none focus-visible:shadow-focus ${endorsementsTab === "household" ? "bg-(--surface-raised) text-(--brand-primary) shadow-inset-panel" : "text-text-muted hover:text-ink"}`}
              >
                Household
              </button>
            </div>
          )}

          {section === "requests" && endorsementsTab === "household" && (
            <section
              className="overflow-hidden rounded-2xl border border-border-default bg-(--surface-raised) md:col-span-2"
              aria-labelledby="household-title"
            >
              <div className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                <div>
                  <h2 id="household-title" className="text-[18px] font-extrabold text-text-strong">
                    Your covered lives
                  </h2>
                  <p className="mt-1 text-[11.5px] text-text-muted">
                    Review the spouse and beneficiaries connected to your membership.
                  </p>
                </div>
                <div className="flex gap-5 text-[11px] text-text-muted">
                  <span>
                    <strong className="block text-[17px] text-text-strong">
                      {profile.spouse ? 1 : 0}
                    </strong>{" "}
                    spouse
                  </span>
                  <span>
                    <strong className="block text-[17px] text-text-strong">
                      {profile.beneficiaries.length}
                    </strong>{" "}
                    beneficiaries
                  </span>
                  <span>
                    <strong className="block text-[17px] text-text-strong">
                      {
                        requests.filter(
                          (request) =>
                            request.status === "PENDING" && request.type !== "MEMBER_DETAILS",
                        ).length
                      }
                    </strong>{" "}
                    pending
                  </span>
                </div>
              </div>
            </section>
          )}

          {section === "requests" && endorsementsTab === "household" && (
            <section
              className="rounded-2xl border border-border-default bg-(--surface-raised) p-5"
              aria-labelledby="spouse-title"
            >
              <div className="mb-3 flex items-center justify-between">
                <div>
                  <h2 id="spouse-title" className="text-[15px] font-bold text-text-strong">
                    Spouse
                  </h2>
                  <p className="mt-0.5 text-[10.5px] text-text-muted">
                    {profile.spouse ? "One spouse is recorded" : "No spouse is currently recorded"}
                  </p>
                </div>
                {!editingSpouse &&
                  (spousePending ? (
                    <span className="rounded-full bg-warning-soft px-2.5 py-0.5 text-[11px] font-semibold text-warning-accent">
                      Review pending
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setEditingSpouse(true)}
                      className="min-h-9 rounded-lg border border-border-default px-3 text-[11.5px] font-semibold text-action-primary hover:bg-surface-subtle"
                    >
                      {profile.spouse ? "Request update" : "Add spouse"}
                    </button>
                  ))}
              </div>
              {profile.spouse ? (
                <dl className="mt-4 divide-y divide-border-default text-[13px]">
                  <div className="py-2.5">
                    <dt className="text-text-muted">Full Name</dt>
                    <dd className="mt-0.5 font-semibold text-ink">{profile.spouse.fullName}</dd>
                  </div>
                  <div className="py-2.5">
                    <dt className="text-text-muted">Ghana Card ID</dt>
                    <dd className="mt-0.5 wrap-break-word font-semibold text-ink">
                      {profile.spouse.ghanaCardId ?? "Not provided"}
                    </dd>
                  </div>
                </dl>
              ) : (
                <div className="text-[13px] text-text-muted">No spouse on record.</div>
              )}
              {editingSpouse && (
                <SpouseForm
                  spouse={profile.spouse}
                  onClose={() => setEditingSpouse(false)}
                  onSubmitted={afterRequestSubmitted}
                />
              )}
            </section>
          )}

          {section === "requests" && endorsementsTab === "household" && (
            <section
              className="rounded-2xl border border-border-default bg-(--surface-raised) p-5"
              aria-labelledby="beneficiaries-title"
            >
              <div className="mb-3 flex items-center justify-between">
                <div>
                  <h2 id="beneficiaries-title" className="text-[15px] font-bold text-text-strong">
                    Beneficiaries ({profile.beneficiaries.length}/10)
                  </h2>
                  <p className="mt-0.5 text-[10.5px] text-text-muted">
                    People nominated to receive eligible benefits
                  </p>
                </div>
                {!addingBeneficiary && profile.beneficiaries.length < 10 && (
                  <button
                    type="button"
                    onClick={() => setAddingBeneficiary(true)}
                    className="min-h-9 rounded-lg bg-action-primary px-3 text-[11.5px] font-bold text-white"
                  >
                    Add beneficiary
                  </button>
                )}
              </div>

              {removeError && (
                <div className="mb-3 rounded-lg bg-danger-soft px-3 py-2 text-[12px] font-semibold text-danger">
                  {removeError}
                </div>
              )}

              {beneficiaryToRemove && (
                <div className="mb-4">
                  <ConfirmationPanel
                    title={`Remove ${beneficiaryToRemove.fullName}?`}
                    description="A removal request will be sent for administrative review. The beneficiary remains on your record until the request is approved."
                    confirmLabel="Request removal"
                    busyLabel="Submitting…"
                    busy={removingId === beneficiaryToRemove.id}
                    onConfirm={() => void removeBeneficiary(beneficiaryToRemove)}
                    onCancel={() => setBeneficiaryToRemove(null)}
                  />
                </div>
              )}

              {profile.beneficiaries.length === 0 ? (
                <div className="text-[13px] text-text-muted">No beneficiaries on record.</div>
              ) : (
                <ul className="divide-y divide-[#e5e9f0]">
                  {profile.beneficiaries.map((b) => {
                    const updatePending = pendingFor("BENEFICIARY_UPDATE", b.id);
                    const removePending = pendingFor("BENEFICIARY_REMOVE", b.id);
                    return (
                      <li key={b.id} className="py-3">
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0">
                            <span className="block truncate text-[13px] font-semibold text-ink">
                              {b.fullName}
                            </span>
                            <span className="mt-0.5 block text-[11px] text-text-muted">
                              {b.relationship.charAt(0) + b.relationship.slice(1).toLowerCase()}
                              {isMinor(b.dateOfBirth) && " · Minor"}
                            </span>
                            {b.trusteeName && (
                              <span className="mt-0.5 block text-[10.5px] text-text-muted">
                                Trustee: {b.trusteeName}
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2.5">
                            {updatePending || removePending ? (
                              <span className="rounded-full bg-warning-soft px-2.5 py-0.5 text-[11px] font-semibold text-warning-accent">
                                Review pending
                              </span>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setEditingBeneficiaryId(
                                      editingBeneficiaryId === b.id ? null : b.id,
                                    )
                                  }
                                  className="min-h-8 rounded-lg border border-border-default px-2.5 text-[11px] font-semibold text-text-strong"
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setBeneficiaryToRemove(b)}
                                  disabled={removingId === b.id}
                                  className="min-h-8 rounded-lg px-2.5 text-[11px] font-semibold text-danger hover:bg-danger-soft disabled:opacity-60"
                                >
                                  Remove
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                        {editingBeneficiaryId === b.id && (
                          <BeneficiaryForm
                            beneficiary={b}
                            onClose={() => setEditingBeneficiaryId(null)}
                            onSubmitted={afterRequestSubmitted}
                          />
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {addingBeneficiary && (
                <BeneficiaryForm
                  beneficiary={null}
                  onClose={() => setAddingBeneficiary(false)}
                  onSubmitted={afterRequestSubmitted}
                />
              )}
            </section>
          )}

          {section === "coverage" && benefitPlan && (
            <section
              className="overflow-hidden rounded-2xl border border-border-default bg-(--surface-raised) md:col-span-2"
              aria-labelledby="coverage-heading"
            >
              <header className="border-b border-border-default px-4 py-4 sm:px-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2
                    id="coverage-heading"
                    className="text-[15px] font-bold text-(--brand-primary)"
                  >
                    My benefit plan
                  </h2>
                </div>
                <dl className="mt-2 grid grid-cols-1 gap-2 text-[12px] sm:grid-cols-2">
                  <div>
                    <dt className="text-text-muted">Effective from</dt>
                    <dd className="font-semibold text-ink">
                      {new Date(benefitPlan.effectiveFrom).toLocaleDateString()}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-text-muted">Collection method</dt>
                    <dd className="font-semibold text-ink">{benefitPlan.collectionMethod}</dd>
                  </div>
                </dl>
                {benefitPlan.note && (
                  <p className="mt-3 max-w-[70ch] text-[12px] leading-relaxed text-text-muted">
                    {benefitPlan.note}
                  </p>
                )}
              </header>
              <div className="overflow-x-auto">
                <table className="w-full min-w-180 table-fixed text-left text-[12.5px]">
                  <caption className="sr-only">
                    Member and spouse benefit amounts with coverage notes
                  </caption>
                  <thead className="bg-surface-subtle text-[10.5px] font-bold uppercase tracking-[0.05em] text-text-muted">
                    <tr>
                      <th scope="col" className="w-[23%] px-4 py-2.5 sm:px-5">
                        Benefit
                      </th>
                      <th scope="col" className="w-[15%] px-3 py-2.5">
                        Member
                      </th>
                      <th scope="col" className="w-[15%] px-3 py-2.5">
                        Spouse
                      </th>
                      <th scope="col" className="px-3 py-2.5 sm:pr-5">
                        Notes
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-default">
                    {benefitPlan.benefits
                      .filter((benefit) => benefit.enabled)
                      .map((benefit) => (
                        <tr key={benefit.type} className="align-top">
                          <th
                            scope="row"
                            className="px-4 py-3.5 font-semibold leading-snug text-(--brand-primary) sm:px-5"
                          >
                            {BENEFIT_LABELS[benefit.type] ?? benefit.type}
                          </th>
                          <td className="px-3 py-3.5 font-semibold tabular-nums text-ink">
                            {formatCurrency(benefit.memberAmount, settings.currency)}
                          </td>
                          <td className="px-3 py-3.5 text-ink">
                            {benefit.spouseAmount !== null ? (
                              <span className="font-semibold tabular-nums">
                                {formatCurrency(benefit.spouseAmount, settings.currency)}
                              </span>
                            ) : (
                              <span className="text-text-muted">Not covered</span>
                            )}
                          </td>
                          <td className="px-3 py-3.5 leading-relaxed text-text-muted sm:pr-5">
                            {benefit.note || "No additional conditions noted."}
                            {benefit.type === "CRITICAL_ILLNESS" &&
                              benefit.namedConditions?.length > 0 && (
                                <details className="mt-2">
                                  <summary className="inline-flex cursor-pointer list-none items-center rounded-lg border border-border-default bg-(--surface-raised) px-2.5 py-1.5 text-[11px] font-bold text-(--brand-primary) hover:bg-surface-subtle focus:outline-none focus-visible:shadow-focus">
                                    View {benefit.namedConditions.length} named{" "}
                                    {benefit.namedConditions.length === 1 ? "illness" : "illnesses"}
                                  </summary>
                                  <ul className="mt-2 grid list-disc grid-cols-1 gap-x-6 gap-y-1 pl-5 text-ink sm:grid-cols-2">
                                    {benefit.namedConditions.map((condition) => (
                                      <li key={condition}>{condition}</li>
                                    ))}
                                  </ul>
                                </details>
                              )}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
              <p className="border-t border-border-default px-4 py-3 text-[11px] text-text-muted sm:px-5">
                On smaller screens, swipe across the table to view all coverage details.
              </p>
            </section>
          )}

          {section === "requests" && endorsementsTab === "requests" && (
            <section
              className="overflow-hidden rounded-2xl border border-border-default bg-(--surface-raised) md:col-span-2"
              aria-labelledby="new-request-heading"
            >
              <header className="border-b border-border-default px-4 py-4 sm:px-5">
                <h2
                  id="new-request-heading"
                  className="text-[15px] font-bold text-(--brand-primary)"
                >
                  Submit a change request
                </h2>
                <p className="mt-1 max-w-[70ch] text-[11.5px] leading-relaxed text-text-muted">
                  Choose what you want to update. Your current record stays unchanged until your
                  GNAT staff review and approve the request.
                </p>
              </header>
              {!requestComposer && (
                <div className="grid grid-cols-1 divide-y divide-border-default sm:grid-cols-3 sm:divide-x sm:divide-y-0">
                  <button
                    type="button"
                    disabled={Boolean(profilePending)}
                    onClick={() => setRequestComposer("MEMBER_DETAILS")}
                    className="group min-h-28 px-4 py-4 text-left hover:bg-surface-subtle focus:outline-none focus-visible:shadow-focus-inset disabled:cursor-not-allowed disabled:opacity-55 sm:px-5"
                  >
                    <span className="block text-[13px] font-bold text-ink">Personal details</span>
                    <span className="mt-1 block text-[11.5px] leading-relaxed text-text-muted">
                      Name, Ghana Card, phone number, or school.
                    </span>
                    {profilePending && (
                      <span className="mt-2 inline-block rounded-full bg-warning-soft px-2 py-0.5 text-[10px] font-bold text-warning">
                        Request pending
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(spousePending)}
                    onClick={() => setRequestComposer("SPOUSE")}
                    className="group min-h-28 px-4 py-4 text-left hover:bg-surface-subtle focus:outline-none focus-visible:shadow-focus-inset disabled:cursor-not-allowed disabled:opacity-55 sm:px-5"
                  >
                    <span className="block text-[13px] font-bold text-ink">
                      {profile.spouse ? "Spouse details" : "Add spouse"}
                    </span>
                    <span className="mt-1 block text-[11.5px] leading-relaxed text-text-muted">
                      Add or update the spouse covered under your membership.
                    </span>
                    {spousePending && (
                      <span className="mt-2 inline-block rounded-full bg-warning-soft px-2 py-0.5 text-[10px] font-bold text-warning">
                        Request pending
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(pendingFor("BENEFICIARY_ADD"))}
                    onClick={() => setRequestComposer("BENEFICIARY_ADD")}
                    className="group min-h-28 px-4 py-4 text-left hover:bg-surface-subtle focus:outline-none focus-visible:shadow-focus-inset disabled:cursor-not-allowed disabled:opacity-55 sm:px-5"
                  >
                    <span className="block text-[13px] font-bold text-ink">Add beneficiary</span>
                    <span className="mt-1 block text-[11.5px] leading-relaxed text-text-muted">
                      Nominate another person to receive eligible benefits.
                    </span>
                    {pendingFor("BENEFICIARY_ADD") && (
                      <span className="mt-2 inline-block rounded-full bg-warning-soft px-2 py-0.5 text-[10px] font-bold text-warning">
                        Request pending
                      </span>
                    )}
                  </button>
                </div>
              )}
              {requestComposer === "MEMBER_DETAILS" && (
                <MemberDetailsForm
                  profile={profile}
                  onClose={() => setRequestComposer(null)}
                  onSubmitted={finishComposedRequest}
                />
              )}
              {requestComposer === "SPOUSE" && (
                <div className="p-4 sm:p-5">
                  <SpouseForm
                    spouse={profile.spouse}
                    onClose={() => setRequestComposer(null)}
                    onSubmitted={finishComposedRequest}
                  />
                </div>
              )}
              {requestComposer === "BENEFICIARY_ADD" && (
                <div className="p-4 sm:p-5">
                  <BeneficiaryForm
                    beneficiary={null}
                    onClose={() => setRequestComposer(null)}
                    onSubmitted={finishComposedRequest}
                  />
                </div>
              )}
              <footer className="border-t border-border-default px-4 py-3 text-[11px] text-text-muted sm:px-5">
                To update or remove an existing beneficiary, use the{" "}
                <button
                  type="button"
                  onClick={() => setEndorsementsTab("household")}
                  className="font-bold text-(--brand-primary) underline-offset-2 hover:underline"
                >
                  Household
                </button>{" "}
                tab and select that person.
              </footer>
            </section>
          )}

          {section === "requests" && endorsementsTab === "requests" && (
            <MemberChangeRequests
              items={requests}
              profile={profile}
              loading={requestsLoading}
              error={requestsError}
              onRefresh={afterRequestSubmitted}
            />
          )}
          {section === "coverage" && !benefitPlan && (
            <div className="rounded-2xl border border-border-default bg-(--surface-raised) p-6 text-[12.5px] text-text-muted md:col-span-2">
              No active benefit plan is available yet.
            </div>
          )}

          {section === "notifications" && <MemberNotifications />}
          {section === "help" && (
            <div className="rounded-2xl border border-border-default bg-(--surface-raised) p-6 md:col-span-2">
              <h2 className="text-[15px] font-bold text-text-strong">Help and support</h2>
              <p className="mt-1 text-[12.5px] text-text-muted">
                Contact {settings.schemeSponsor} if you need help with your membership record.
              </p>
              <div className="mt-4 flex flex-wrap gap-2 text-[12px]">
                {settings.organizationPhone && (
                  <a
                    className="rounded-lg border border-border-default px-3 py-2 font-semibold text-text-strong no-underline"
                    href={`tel:${settings.organizationPhone}`}
                  >
                    Call {settings.organizationPhone}
                  </a>
                )}
                {settings.organizationEmail && (
                  <a
                    className="rounded-lg border border-border-default px-3 py-2 font-semibold text-text-strong no-underline"
                    href={`mailto:${settings.organizationEmail}`}
                  >
                    Email support
                  </a>
                )}
              </div>
              {settings.privacyNotice && (
                <div className="mt-5 border-t border-border-default pt-4">
                  <h3 className="text-[13px] font-bold text-text-strong">Privacy notice</h3>
                  <p className="mt-1 max-w-[75ch] whitespace-pre-wrap text-[12px] leading-relaxed text-text-muted">
                    {settings.privacyNotice}
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="rounded-2xl border border-border-default bg-white p-6 text-[13px] text-text-muted">
          We couldn't load your profile.
        </div>
      )}
    </div>
  );
}
