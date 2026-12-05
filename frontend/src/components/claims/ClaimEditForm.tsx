import { useEffect, useState } from "react";
import api from "@/lib/api";
import Button from "@/components/ui/Button";
import { Alert } from "@/components/ui/Feedback";
import { InputField } from "@/components/ui/FormField";
import { getApiError } from "@/lib/errorExtract";
import { DeathDisabilitySection } from "@/features/claims/DeathDisabilitySection";
import { CriticalIllnessSection } from "@/features/claims/CriticalIllnessSection";
import { HospitalizationSection } from "@/features/claims/HospitalizationSection";
import { applyGhanaCardIdChange, formatGhanaCardIdInput } from "@/lib/ghanaCardId";
import { nightsBetween, type ClaimType } from "@/lib/claimDocuments";

type EditableClaim = {
  id: number;
  claimType: ClaimType | null;
  provider: string;
  status: string;
  deliveryState: string;
  source: "STAFF" | "MEMBER_PORTAL";
  reviewedAt: string | null;
  claimantIdNumber: string | null;
  claimantContact: Record<string, string> | null;
  claimDetails: Record<string, unknown> | null;
  paymentDetails: Record<string, string> | null;
  notes: string | null;
};

const asDate = (value: unknown) => (typeof value === "string" ? value.slice(0, 10) : "");
const asText = (value: unknown) => (typeof value === "string" ? value : "");

export default function ClaimEditForm({
  claim,
  onSaved,
}: {
  claim: EditableClaim;
  onSaved: () => void | Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const [claimantIdNumber, setClaimantIdNumber] = useState("");
  const [primaryPhone, setPrimaryPhone] = useState("");
  const [payeeName, setPayeeName] = useState("");
  const [notes, setNotes] = useState("");

  const [subjectName, setSubjectName] = useState("");
  const [relationship, setRelationship] = useState("");
  const [dateOfEvent, setDateOfEvent] = useState("");
  const [cause, setCause] = useState("");

  const [diagnosisDate, setDiagnosisDate] = useState("");
  const [diagnosingHospital, setDiagnosingHospital] = useState("");
  const [diagnosingPhysician, setDiagnosingPhysician] = useState("");
  const [illnesses, setIllnesses] = useState<string[]>([]);
  const [illness, setIllness] = useState("");
  const [illnessOther, setIllnessOther] = useState("");

  const [hospitalName, setHospitalName] = useState("");
  const [admissionDate, setAdmissionDate] = useState("");
  const [dischargeDate, setDischargeDate] = useState("");
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (!editing || claim.claimType !== "CRITICAL_ILLNESS") return;
    api
      .get("/claims/illnesses")
      .then((response) => setIllnesses(response.data.data.illnesses))
      .catch(() => setIllnesses([]));
  }, [editing, claim.claimType]);

  const eligible =
    claim.provider === "Claims System" &&
    claim.status === "PENDING" &&
    ["NOT_SENT", "FAILED", "UNKNOWN"].includes(claim.deliveryState) &&
    (claim.source === "STAFF" || Boolean(claim.reviewedAt));
  if (!eligible) return null;

  const startEditing = () => {
    const details = claim.claimDetails ?? {};
    setClaimantIdNumber(formatGhanaCardIdInput(claim.claimantIdNumber ?? ""));
    setPrimaryPhone(asText(claim.claimantContact?.primaryPhone));
    setPayeeName(asText(claim.paymentDetails?.payeeName));
    setNotes(claim.notes ?? "");
    setSubjectName(asText(details.subjectName));
    setRelationship(asText(details.relationship));
    setDateOfEvent(asDate(details.dateOfEvent));
    setCause(asText(details.cause));
    setDiagnosisDate(asDate(details.diagnosisDate));
    setDiagnosingHospital(asText(details.diagnosingHospital));
    setDiagnosingPhysician(asText(details.diagnosingPhysician));
    setIllness(asText(details.illness));
    setIllnessOther(asText(details.illnessOther));
    setHospitalName(asText(details.hospitalName));
    setAdmissionDate(asDate(details.admissionDate));
    setDischargeDate(asDate(details.dischargeDate));
    setReason(asText(details.reason));
    setError("");
    setEditing(true);
  };

  const buildClaimDetails = () => {
    if (claim.claimType === "DEATH" || claim.claimType === "TOTAL_PERMANENT_DISABILITY")
      return { subjectName, relationship, dateOfEvent, cause };
    if (claim.claimType === "CRITICAL_ILLNESS")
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

  const save = async () => {
    setBusy(true);
    setError("");
    try {
      await api.patch(`/claims/submissions/${claim.id}`, {
        claimType: claim.claimType,
        claimantIdNumber,
        claimantContact: {
          fullName: asText(claim.claimantContact?.fullName) || "Claimant",
          primaryPhone,
          nationality: asText(claim.claimantContact?.nationality) || "Ghanaian",
          email: asText(claim.claimantContact?.email),
          gpsAddress: asText(claim.claimantContact?.gpsAddress),
          residentialAddress: asText(claim.claimantContact?.residentialAddress),
        },
        claimDetails: buildClaimDetails(),
        paymentDetails: payeeName ? { payeeName } : {},
        notes,
      });
      setEditing(false);
      await onSaved();
    } catch (caught) {
      setError(getApiError(caught)?.message || "These changes could not be saved.");
    } finally {
      setBusy(false);
    }
  };

  const nights =
    admissionDate && dischargeDate ? nightsBetween(admissionDate, dischargeDate) : null;

  if (!editing)
    return (
      <div className="mb-4">
        <Button variant="secondary" size="sm" onClick={startEditing}>
          Edit claim details
        </Button>
      </div>
    );

  return (
    <div className="mb-4 rounded-xl border border-border-default bg-(--surface-raised) p-5">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-[13px] font-extrabold text-text-strong">Edit claim details</h2>
        <button
          type="button"
          onClick={() => setEditing(false)}
          className="text-xs font-bold text-text-muted hover:text-text-strong"
        >
          Cancel
        </button>
      </div>
      {error && (
        <div className="mb-3">
          <Alert tone="error">{error}</Alert>
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <InputField
          label="Mobile number"
          required
          value={primaryPhone}
          onChange={(event) => setPrimaryPhone(event.target.value)}
          placeholder="024XXXXXXX"
        />
        <InputField
          label="Ghana Card number"
          required
          value={claimantIdNumber}
          onChange={(event) => setClaimantIdNumber(applyGhanaCardIdChange(event))}
          placeholder="GHA-000000000-0"
        />
      </div>

      {(claim.claimType === "DEATH" || claim.claimType === "TOTAL_PERMANENT_DISABILITY") && (
        <DeathDisabilitySection
          claimType={claim.claimType}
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
      {claim.claimType === "CRITICAL_ILLNESS" && (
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
      {claim.claimType === "HOSPITALIZATION" && (
        <HospitalizationSection
          subjectName={subjectName}
          setSubjectName={setSubjectName}
          hospitalName={hospitalName}
          admissionDate={admissionDate}
          dischargeDate={dischargeDate}
          reason={reason}
          nights={nights}
          nightsEligible={nights === null || nights >= 10}
          setHospitalName={setHospitalName}
          setAdmissionDate={setAdmissionDate}
          setDischargeDate={setDischargeDate}
          setReason={setReason}
        />
      )}

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <InputField
          label="Payee name"
          value={payeeName}
          onChange={(event) => setPayeeName(event.target.value)}
        />
      </div>
      <div className="mt-4">
        <label className="mb-1 block text-xs font-bold text-text-strong" htmlFor="claim-edit-notes">
          Notes
        </label>
        <textarea
          id="claim-edit-notes"
          className="w-full rounded-lg border border-border-default p-2 text-sm"
          rows={2}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
        />
      </div>

      <div className="mt-5">
        <Button loading={busy} onClick={() => void save()}>
          Save changes
        </Button>
      </div>
    </div>
  );
}
