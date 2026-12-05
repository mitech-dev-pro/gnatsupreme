import ClaimDraftControls from "./ClaimDraftControls";
import { useClaimDraft } from "./useClaimDraft";
import type { ClaimDraftPayload } from "./claimDrafts.model";
import { DeathDisabilitySection } from "./DeathDisabilitySection";
import { CriticalIllnessSection } from "./CriticalIllnessSection";
import { HospitalizationSection } from "./HospitalizationSection";
import { ClaimPaymentSection } from "./ClaimPaymentSection";
import { SectionTitle, ReadOnlyField, Progress } from "./ClaimFormLayout";
import type { ContactDetails } from "./claimForm.types";
import ClaimDocumentChecklist, {
  type UploadedClaimDocument,
} from "@/components/claims/ClaimDocumentChecklist";
import { claimantContactForSubmission } from "./claimForm.payload";
import Button from "@/components/ui/Button";
import { Alert } from "@/components/ui/Feedback";
import { InputField } from "@/components/ui/FormField";
import api from "@/lib/api";
import {
  CLAIM_TYPES,
  claimSupportsSpouse,
  hasRequiredDocuments,
  HOSPITALIZATION_MINIMUM_NIGHTS,
  nightsBetween,
  type ClaimType,
} from "@/lib/claimDocuments";
import { formatCurrency } from "@/lib/currency";
import { getApiError } from "@/lib/errorExtract";
import {
  applyGhanaCardIdChange,
  formatGhanaCardIdInput,
  hasGhanaCardIdDigits,
} from "@/lib/ghanaCardId";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";

type MemberLookup = {
  id: number;
  controllerId: string;
  fullName: string;
  phone: string | null;
  email: string | null;
  ghanaCardId: string | null;
  school: string;
  status: string;
  district: {
    id: number;
    name: string;
    region: { id: number; name: string };
  } | null;
  spouse: { id: number; fullName: string; ghanaCardId: string | null } | null;
};

const PAGE_LABELS = ["Policy and identification", "Declaration"];

export default function ClaimNew() {
  const navigate = useNavigate();
  const submissionKey = useRef<string>(crypto.randomUUID());
  const submitting = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [page, setPage] = useState(-1);
  const [staffId, setStaffId] = useState("");
  const [member, setMember] = useState<MemberLookup | null>(null);
  const [claimType, setClaimType] = useState<ClaimType | "">("");
  const [claimantType, setClaimantType] = useState<"MEMBER" | "SPOUSE">("MEMBER");
  const claimantIdType = "GHANA_CARD";
  const [claimantIdNumber, setClaimantIdNumber] = useState("");
  const [estimate, setEstimate] = useState<{
    amount: string | null;
    available: boolean;
    note: string | null;
  } | null>(null);
  const [documents, setDocuments] = useState<UploadedClaimDocument[]>([]);
  const [uploadingSlot, setUploadingSlot] = useState<string | null>(null);
  const [docError, setDocError] = useState("");

  // Death / Total & Permanent Disability
  const [subjectName, setSubjectName] = useState("");
  const [relationship, setRelationship] = useState("");
  const [dateOfEvent, setDateOfEvent] = useState("");
  const [cause, setCause] = useState("");

  // Critical illness
  const [diagnosisDate, setDiagnosisDate] = useState("");
  const [diagnosingHospital, setDiagnosingHospital] = useState("");
  const [diagnosingPhysician, setDiagnosingPhysician] = useState("");
  const [illnesses, setIllnesses] = useState<string[]>([]);
  const [illness, setIllness] = useState("");
  const [illnessOther, setIllnessOther] = useState("");

  // Hospitalization
  const [hospitalName, setHospitalName] = useState("");
  const [admissionDate, setAdmissionDate] = useState("");
  const [dischargeDate, setDischargeDate] = useState("");
  const [reason, setReason] = useState("");

  const [contact, setContact] = useState<ContactDetails>({
    fullName: "",
    primaryPhone: "",
    additionalPhone: "",
    email: "",
    gpsAddress: "",
    residentialAddress: "",
    nationality: "Ghanaian",
  });
  // Mode of payment is always cheque in practice, so this isn't a user choice -- keeping it as a
  // named constant (rather than inlining "CHEQUE" everywhere below) documents that intent and
  // keeps the submit payload/paymentComplete check unchanged in shape.
  const paymentMethod = "CHEQUE";
  const [paymentDetails, setPaymentDetails] = useState<Record<string, string>>({});
  const [declaration, setDeclaration] = useState(false);
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const restoredSubject = useRef(false);
  const draftPayload: ClaimDraftPayload = {
    claimType,
    claimantType,
    claimantIdNumber,
    contact: claimantContactForSubmission(contact),
    details: {
      subjectName,
      relationship,
      dateOfEvent,
      cause,
      diagnosisDate,
      diagnosingHospital,
      diagnosingPhysician,
      illness,
      illnessOther,
      hospitalName,
      admissionDate,
      dischargeDate,
      reason,
    },
    paymentDetails,
    notes,
    page,
  };
  const draft = useClaimDraft({
    audience: "staff",
    memberId: member?.id,
    payload: draftPayload,
    documentIds: documents.map((file) => file.id),
    ready: true,
    getSubmissionKey: () => submissionKey.current,
    setSubmissionKey: (value) => {
      submissionKey.current = value;
    },
    pending: busy || Boolean(uploadingSlot),
    apply: async (saved, signal) => {
      const response = await api.get("/claims/member-lookup", {
        params: { staffId: saved.member.controllerId },
        signal,
      });
      if (signal.aborted) return;
      setMember(response.data.data);
      setStaffId(saved.member.controllerId);
      restoredSubject.current = true;
      const data = saved.payload;
      setClaimType(data.claimType);
      setClaimantType(data.claimantType);
      setClaimantIdNumber(data.claimantIdNumber);
      setContact({ ...data.contact, primaryPhone: "", additionalPhone: "" });
      setPaymentDetails(data.paymentDetails);
      setNotes(data.notes);
      setDocuments(saved.documents);
      setDeclaration(false);
      setPage(0);
      setSubjectName(data.details.subjectName);
      setRelationship(data.details.relationship);
      setDateOfEvent(data.details.dateOfEvent);
      setCause(data.details.cause);
      setDiagnosisDate(data.details.diagnosisDate);
      setDiagnosingHospital(data.details.diagnosingHospital);
      setDiagnosingPhysician(data.details.diagnosingPhysician);
      setIllness(data.details.illness);
      setIllnessOther(data.details.illnessOther);
      setHospitalName(data.details.hospitalName);
      setAdmissionDate(data.details.admissionDate);
      setDischargeDate(data.details.dischargeDate);
      setReason(data.details.reason);
    },
  });

  useEffect(() => {
    if (page >= 0) {
      headingRef.current?.focus();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, [page]);
  useEffect(() => {
    if (claimType !== "CRITICAL_ILLNESS") return;
    api
      .get("/claims/illnesses")
      .then((response) => setIllnesses(response.data.data.illnesses))
      .catch(() => setIllnesses([]));
  }, [claimType]);
  useEffect(() => {
    if (restoredSubject.current) {
      restoredSubject.current = false;
      return;
    }
    if (!claimType) return;
    setSubjectName(
      claimantType === "SPOUSE" ? (member?.spouse?.fullName ?? "") : (member?.fullName ?? ""),
    );
    if (claimType === "DEATH" || claimType === "TOTAL_PERMANENT_DISABILITY")
      setRelationship(claimantType === "SPOUSE" ? "Spouse" : "Self");
  }, [claimType, claimantType, member]);

  const claimLabel = CLAIM_TYPES.find((item) => item.value === claimType)?.label ?? "Claim";
  const nights =
    admissionDate && dischargeDate ? nightsBetween(admissionDate, dischargeDate) : null;
  const nightsEligible = nights === null || nights >= HOSPITALIZATION_MINIMUM_NIGHTS;
  const uploadedSlotKeys = new Set(
    documents.map((doc) => doc.slotKey).filter((key): key is string => Boolean(key)),
  );
  const documentsComplete = claimType ? hasRequiredDocuments(claimType, uploadedSlotKeys) : false;
  const updatePayment = (field: string, value: string) =>
    setPaymentDetails((current) => ({ ...current, [field]: value }));

  const setCoveredPerson = (value: "MEMBER" | "SPOUSE") => {
    setClaimantType(value);
    setEstimate(null);
    const selected = value === "SPOUSE" ? member?.spouse : member;
    setClaimantIdNumber(formatGhanaCardIdInput(selected?.ghanaCardId ?? ""));
    setContact({
      fullName: selected?.fullName ?? "",
      primaryPhone: value === "MEMBER" ? (member?.phone ?? "") : "",
      additionalPhone: "",
      email: value === "MEMBER" ? (member?.email ?? "") : "",
      gpsAddress: "",
      residentialAddress: "",
      nationality: "Ghanaian",
    });
  };

  const selectClaimType = (type: ClaimType) => {
    setClaimType(type);
    setEstimate(null);
    setDocuments([]);
    setDocError("");
    setSubjectName("");
    setRelationship("");
    setDateOfEvent("");
    setCause("");
    setDiagnosisDate("");
    setDiagnosingHospital("");
    setDiagnosingPhysician("");
    setIllness("");
    setIllnessOther("");
    setHospitalName("");
    setAdmissionDate("");
    setDischargeDate("");
    setReason("");
    setCoveredPerson(claimSupportsSpouse(type) ? claimantType : "MEMBER");
  };

  const lookup = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const response = await api.get("/claims/member-lookup", {
        params: { staffId: staffId.trim() },
      });
      const found = response.data.data as MemberLookup;
      setMember(found);
      setClaimantType("MEMBER");
      setClaimantIdNumber(formatGhanaCardIdInput(found.ghanaCardId ?? ""));
      setContact({
        fullName: found.fullName,
        primaryPhone: found.phone ?? "",
        additionalPhone: "",
        email: found.email ?? "",
        gpsAddress: "",
        residentialAddress: "",
        nationality: "Ghanaian",
      });
      setPage(0);
    } catch (caught: unknown) {
      setError(getApiError(caught)?.message || "We could not find that member.");
    } finally {
      setBusy(false);
    }
  };

  const getEstimate = async () => {
    if (!member || !claimType) return;
    setBusy(true);
    setError("");
    try {
      const response = await api.get("/claims/estimate", {
        params: { memberId: member.id, claimType, claimantType },
      });
      setEstimate(response.data.data);
    } catch (caught: unknown) {
      setError(getApiError(caught)?.message || "The estimate could not be calculated.");
    } finally {
      setBusy(false);
    }
  };

  const uploadDocument = async (slotKey: string, file: File) => {
    if (!member) return;
    setUploadingSlot(slotKey);
    setDocError("");
    const body = new FormData();
    body.append("file", file);
    body.append("category", "CLAIM_DOCUMENT");
    body.append("slotKey", slotKey);
    try {
      const response = await api.post(`/members/${member.id}/files`, body);
      setDocuments((current) => [
        ...current,
        {
          id: response.data.data.id,
          slotKey: response.data.data.slotKey,
          originalName: response.data.data.originalName,
        },
      ]);
    } catch (caught: unknown) {
      setDocError(getApiError(caught)?.message || "Document upload failed.");
    } finally {
      setUploadingSlot(null);
    }
  };

  const removeDocument = async (file: UploadedClaimDocument) => {
    setDocError("");
    try {
      // Deletes the actual stored file, not just this form's local reference to it -- without
      // this, a wrong-document upload followed by remove left the file (and its blob) sitting in
      // backend storage forever, orphaned and unreachable from any UI. The backend already
      // refuses this (409, with a clear message) if the file turns out to be attached to a
      // filed claim or a saved draft by the time this runs, so it's safe to always attempt.
      await api.delete(`/files/${file.id}`);
      setDocuments((current) => current.filter((item) => item.id !== file.id));
    } catch (caught: unknown) {
      setDocError(getApiError(caught)?.message || "The document could not be removed.");
    }
  };

  const buildClaimDetails = () => {
    if (claimType === "DEATH" || claimType === "TOTAL_PERMANENT_DISABILITY")
      return { subjectName, relationship, dateOfEvent, cause };
    if (claimType === "CRITICAL_ILLNESS")
      return {
        subjectName,
        diagnosisDate,
        diagnosingHospital,
        diagnosingPhysician,
        illness,
        illnessOther: illness === "Others" ? illnessOther : undefined,
      };
    return { subjectName, hospitalName, admissionDate, dischargeDate, reason };
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (
      !member ||
      !declaration ||
      !claimType ||
      submitting.current ||
      draft.saving ||
      uploadingSlot
    )
      return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const savedDraft = await draft.persist();
      const response = await api.post(
        "/claims/submissions",
        {
          memberId: member.id,
          draftId: savedDraft.id,
          draftRevision: savedDraft.revision,
          claimType,
          claimDetails: buildClaimDetails(),
          claimantType,
          claimantIdType,
          claimantIdNumber,
          claimantContact: claimantContactForSubmission(contact),
          paymentMethod,
          paymentDetails,
          documentIds: documents.map((file) => file.id),
          notes,
        },
        { headers: { "Idempotency-Key": submissionKey.current } },
      );
      draft.markSubmitted();
      const result = response.data.data;
      navigate("/claims", {
        replace: true,
        state: {
          success:
            result.deliveryState === "ACCEPTED"
              ? `Claim ${result.externalClaimId} was submitted successfully.`
              : result.deliveryState === "NOT_SENT"
                ? "Claim saved. Claims Portal is not configured yet -- it will be sent once available."
                : "Claim saved, but delivery to Claims Portal did not complete. Check its status from the list.",
        },
      });
    } catch (caught: unknown) {
      const issues = getApiError(caught)?.errors as Array<{ message?: string }> | undefined;
      setError(
        issues
          ?.map((issue) => issue.message)
          .filter(Boolean)
          .join(" ") ||
          getApiError(caught)?.message ||
          "The submission outcome is unknown. Check claim history before starting another claim.",
      );
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const leave = () => navigate("/claims");
  const page0Complete =
    Boolean(claimType) &&
    nightsEligible &&
    documentsComplete &&
    hasGhanaCardIdDigits(claimantIdNumber) &&
    contact.primaryPhone.trim().length >= 7;

  if (draft.loading || draft.loadError)
    return (
      <div className="space-y-4">
        {draft.loading ? (
          <p role="status">Loading saved draft…</p>
        ) : (
          <Alert tone="error">{draft.loadError}</Alert>
        )}
        <Button variant="secondary" onClick={leave}>
          Back to claims
        </Button>
      </div>
    );

  if (page === -1)
    return (
      <div className="-mx-4 -my-5 grid min-h-[calc(100vh-74px)] place-items-center bg-app-bg px-4 py-10 sm:-mx-7 sm:-my-6">
        <section
          className="w-full max-w-md rounded-xl border border-border-default bg-(--surface-raised) p-6 shadow-control sm:p-7"
          aria-labelledby="claim-lookup-heading"
        >
          <button
            type="button"
            onClick={() => navigate("/claims")}
            className="mb-5 text-[11.5px] font-bold text-text-muted hover:text-text-strong"
          >
            ← Back to claims
          </button>
          <h1 id="claim-lookup-heading" className="text-[22px] font-extrabold text-text-strong">
            File a claim
          </h1>
          <p className="mt-1 text-[12.5px] leading-relaxed text-text-muted">
            Find the member before entering claim information.
          </p>
          <div className="my-5 rounded-lg bg-brand-navy px-4 py-3 text-[12.5px] font-semibold text-text-on-action">
            Provide the member's Staff ID to continue.
          </div>
          {error && (
            <div className="mb-4">
              <Alert tone="error">{error}</Alert>
            </div>
          )}
          <form onSubmit={lookup}>
            <InputField
              label="Staff ID"
              required
              autoFocus
              value={staffId}
              onChange={(event) => {
                setStaffId(event.target.value);
                setError("");
              }}
              placeholder="Enter Staff ID"
            />
            <Button
              type="submit"
              loading={busy}
              loadingLabel="Finding member..."
              disabled={!staffId.trim()}
              className="mt-5"
            >
              Continue
            </Button>
          </form>
        </section>
      </div>
    );

  return (
    <div className="mx-auto max-w-295 pb-6">
      <div className="mb-4 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={leave}
          className="text-[11.5px] font-bold text-text-muted hover:text-text-strong"
        >
          ← Back to claims
        </button>
        <span className="text-[11px] font-semibold text-text-muted">
          Step {page + 1} of {PAGE_LABELS.length}
        </span>
      </div>
      <div className="grid gap-4 lg:grid-cols-[1fr_300px] lg:items-start">
        <main className="overflow-hidden rounded-xl border border-border-default bg-(--surface-raised) shadow-panel">
          <header className="border-b border-border-strong px-5 py-5 sm:px-7">
            <h1
              ref={headingRef}
              tabIndex={-1}
              className="text-[22px] font-extrabold text-text-strong"
            >
              File a claim
            </h1>
            <p className="mt-1 text-[12px] text-text-muted">{PAGE_LABELS[page]}</p>
          </header>
          <div className="p-5 sm:p-7">
            <div
              className="mb-5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-info-border bg-info-soft px-4 py-3 text-[12.5px] text-text-strong"
              role="status"
            >
              <span
                aria-hidden="true"
                className="grid size-5 place-items-center rounded-full bg-brand-navy text-[11px] font-bold text-text-on-action"
              >
                i
              </span>
              <strong>{claimType ? claimLabel : "New claim"}</strong>
              <span>for Staff ID {member?.controllerId}</span>
              <span className="font-bold text-success">[{member?.status}]</span>
            </div>
            <ClaimDraftControls
              draft={draft}
              payload={draftPayload}
              documents={documents}
              busy={busy || Boolean(uploadingSlot)}
            />
            <p className="mb-5 text-[12px] font-semibold text-text-muted">
              Fields marked <span className="text-danger">*</span> are required.
            </p>
            {error && (
              <div className="mb-5">
                <Alert tone="error">{error}</Alert>
              </div>
            )}

            {page === 0 && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  setError("");
                  if (page0Complete) setPage(1);
                }}
              >
                <SectionTitle>Member on record</SectionTitle>
                <div className="grid gap-4 sm:grid-cols-2">
                  <ReadOnlyField label="Member Name" value={member?.fullName ?? ""} />
                  <ReadOnlyField
                    label="Staff ID / Controller ID"
                    value={`${member?.controllerId} [${member?.status}]`}
                  />
                  <ReadOnlyField
                    label="District"
                    value={member?.district?.name ?? "Not assigned"}
                  />
                  <ReadOnlyField
                    label="Region"
                    value={member?.district?.region.name ?? "Not assigned"}
                  />
                </div>

                <div className="mt-7">
                  <SectionTitle>1. Select claim type</SectionTitle>
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    {CLAIM_TYPES.map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        aria-pressed={claimType === item.value}
                        onClick={() => selectClaimType(item.value)}
                        className={`rounded-xl border-1.5 p-4 text-left bg-slate-200/50 transition-[border-color,background-color] ${claimType === item.value ? "border-action-primary bg-info-soft shadow-selected" : "border-border-default bg-(--surface-raised) hover:border-action-primary"}`}
                      >
                        <div className="text-[15px] font-extrabold text-text-strong">
                          {item.label}
                        </div>
                        <div className="mt-1 text-[11px] text-text-muted">{item.coverage}</div>
                      </button>
                    ))}
                  </div>
                </div>

                {claimType && (
                  <>
                    {claimSupportsSpouse(claimType) && (
                      <div className="mt-7">
                        <SectionTitle>Who is this claim for?</SectionTitle>
                        <div className="flex flex-col gap-2 sm:flex-row">
                          <label
                            className={`flex min-h-10 flex-1 cursor-pointer items-center gap-2 rounded-lg border px-3 text-[12.5px] font-semibold ${claimantType === "MEMBER" ? "border-action-primary bg-info-soft text-text-strong" : "border-border-default text-ink"}`}
                          >
                            <input
                              type="radio"
                              name="claimantType"
                              checked={claimantType === "MEMBER"}
                              onChange={() => setCoveredPerson("MEMBER")}
                              className="size-4 accent-action-primary"
                            />
                            For member — {member?.fullName}
                          </label>
                          {member?.spouse && (
                            <label
                              className={`flex min-h-10 flex-1 cursor-pointer items-center gap-2 rounded-lg border px-3 text-[12.5px] font-semibold ${claimantType === "SPOUSE" ? "border-action-primary bg-info-soft text-text-strong" : "border-border-default text-ink"}`}
                            >
                              <input
                                type="radio"
                                name="claimantType"
                                checked={claimantType === "SPOUSE"}
                                onChange={() => setCoveredPerson("SPOUSE")}
                                className="size-4 accent-action-primary"
                              />
                              For spouse — {member.spouse.fullName}
                            </label>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="mt-7 flex flex-col gap-3 rounded-lg border border-border-default bg-surface-subtle px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                      <div>
                        <p className="text-[12px] font-bold text-text-strong">
                          Estimated claim amount{" "}
                          <span className="font-normal text-text-muted">(optional)</span>
                        </p>
                        <p className="mt-0.5 text-[11.5px] text-text-muted">
                          You can continue without calculating an estimate.
                        </p>
                      </div>
                      <Button
                        variant="secondary"
                        loading={busy}
                        loadingLabel="Calculating..."
                        onClick={getEstimate}
                        className="w-full sm:w-auto"
                      >
                        Calculate estimate
                      </Button>
                    </div>
                    {estimate && (
                      <div className="mt-4 rounded-lg border border-success-border bg-success-soft px-4 py-3">
                        <span className="text-[11px] font-bold uppercase tracking-wide text-success">
                          Estimated benefit
                        </span>
                        <strong className="ml-3 text-[17px] text-text-strong">
                          {estimate.available ? formatCurrency(estimate.amount) : "Not configured"}
                        </strong>
                        <p className="mt-1 text-[11.5px] text-text-muted">
                          {estimate.available
                            ? "Calculated from the active benefit plan. Final assessment may differ."
                            : "No benefit amount is configured for this selection."}
                        </p>
                      </div>
                    )}

                    {(claimType === "DEATH" || claimType === "TOTAL_PERMANENT_DISABILITY") && (
                      <DeathDisabilitySection
                        claimType={claimType}
                        subjectName={subjectName}
                        relationship={relationship}
                        dateOfEvent={dateOfEvent}
                        cause={cause}
                        setSubjectName={setSubjectName}
                        setRelationship={setRelationship}
                        setDateOfEvent={setDateOfEvent}
                        setCause={setCause}
                      />
                    )}

                    {claimType === "CRITICAL_ILLNESS" && (
                      <CriticalIllnessSection
                        subjectName={subjectName}
                        setSubjectName={setSubjectName}
                        diagnosisDate={diagnosisDate}
                        diagnosingHospital={diagnosingHospital}
                        diagnosingPhysician={diagnosingPhysician}
                        illness={illness}
                        illnessOther={illnessOther}
                        illnesses={illnesses}
                        setDiagnosisDate={setDiagnosisDate}
                        setDiagnosingHospital={setDiagnosingHospital}
                        setDiagnosingPhysician={setDiagnosingPhysician}
                        setIllness={setIllness}
                        setIllnessOther={setIllnessOther}
                      />
                    )}

                    {claimType === "HOSPITALIZATION" && (
                      <HospitalizationSection
                        subjectName={subjectName}
                        setSubjectName={setSubjectName}
                        hospitalName={hospitalName}
                        admissionDate={admissionDate}
                        dischargeDate={dischargeDate}
                        reason={reason}
                        nights={nights}
                        nightsEligible={nightsEligible}
                        setHospitalName={setHospitalName}
                        setAdmissionDate={setAdmissionDate}
                        setDischargeDate={setDischargeDate}
                        setReason={setReason}
                      />
                    )}

                    <div className="mt-7">
                      <SectionTitle>Contact details</SectionTitle>
                      <InputField
                        label="Mobile number"
                        required
                        hint="Required by Claims Portal to submit this claim."
                        value={contact.primaryPhone}
                        onChange={(event) =>
                          setContact((current) => ({
                            ...current,
                            primaryPhone: event.target.value,
                          }))
                        }
                        placeholder="024XXXXXXX"
                      />
                    </div>

                    <div className="mt-7">
                      <SectionTitle>Mode of identification</SectionTitle>
                      <div className="grid gap-4 sm:grid-cols-2">
                        <ReadOnlyField label="Claimant ID type" value="Ghana Card" />
                        <InputField
                          label="Ghana Card number"
                          required
                          hint="Required to continue. Use the format GHA-000000000-0."
                          value={claimantIdNumber}
                          onChange={(event) => setClaimantIdNumber(applyGhanaCardIdChange(event))}
                          placeholder="GHA-000000000-0"
                        />
                      </div>
                    </div>

                    <div className="mt-7">
                      <SectionTitle>Documents you're presenting</SectionTitle>
                      <ClaimDocumentChecklist
                        claimType={claimType}
                        documents={documents}
                        uploadingSlot={uploadingSlot}
                        error={docError}
                        onUpload={uploadDocument}
                        onRemove={removeDocument}
                      />
                    </div>
                  </>
                )}

                <div className="mt-7 rounded-lg bg-surface-subtle p-4">
                  <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                    <Button variant="secondary" onClick={leave}>
                      Cancel
                    </Button>
                    <Button type="submit" disabled={!page0Complete}>
                      Next
                    </Button>
                  </div>
                </div>
                <Progress labels={PAGE_LABELS} page={page} />
              </form>
            )}

            {page === 1 && (
              <form onSubmit={submit}>
                <ClaimPaymentSection
                  source="STAFF"
                  paymentDetails={paymentDetails}
                  declaration={declaration}
                  notes={notes}
                  updatePayment={updatePayment}
                  setDeclaration={setDeclaration}
                  setNotes={setNotes}
                />
                <div className="mt-7 flex flex-col-reverse gap-2 rounded-lg bg-surface-subtle p-4 sm:flex-row sm:justify-between">
                  <Button variant="secondary" onClick={() => setPage(0)}>
                    Back
                  </Button>
                  <Button
                    type="submit"
                    loading={busy}
                    loadingLabel="Submitting claim..."
                    disabled={!declaration || draft.saving || Boolean(uploadingSlot)}
                  >
                    Submit claim
                  </Button>
                </div>
                <Progress labels={PAGE_LABELS} page={page} />
              </form>
            )}
          </div>
        </main>

        <aside className="rounded-xl border border-border-default bg-(--surface-raised) p-5 shadow-panel">
          <h2 className="mb-3 text-[13px] font-extrabold text-text-strong">Benefit summary</h2>
          <dl className="space-y-2.5 text-[12px]">
            <div className="flex justify-between border-b border-border-default pb-2">
              <dt className="text-text-muted">Claim type</dt>
              <dd className="font-semibold text-ink">{claimType ? claimLabel : "Not selected"}</dd>
            </div>
            <div className="flex justify-between border-b border-border-default pb-2">
              <dt className="text-text-muted">Filing for</dt>
              <dd className="font-semibold text-ink">
                {claimantType === "SPOUSE" ? "Spouse" : "Member"}
              </dd>
            </div>
            <div className="flex justify-between border-b border-border-default pb-2">
              <dt className="text-text-muted">Estimated benefit</dt>
              <dd className="font-semibold text-success">
                {estimate?.available ? formatCurrency(estimate.amount) : "Not calculated"}
              </dd>
            </div>
            <div className="flex justify-between border-b border-border-default pb-2">
              <dt className="text-text-muted">Member</dt>
              <dd className="font-semibold text-ink">{member?.fullName ?? "—"}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-text-muted">District</dt>
              <dd className="font-semibold text-ink">{member?.district?.name ?? "Not assigned"}</dd>
            </div>
          </dl>
          {claimType && (
            <div className="mt-3 rounded-lg bg-surface-subtle px-3 py-2 text-[11.5px] font-bold text-text-strong">
              {documents.length} document{documents.length === 1 ? "" : "s"} attached
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
