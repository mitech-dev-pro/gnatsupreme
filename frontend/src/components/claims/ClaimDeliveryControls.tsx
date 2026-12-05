import { useEffect, useRef, useState } from "react";
import api from "@/lib/api";
import Button from "@/components/ui/Button";
import { Alert } from "@/components/ui/Feedback";
import ClaimPossibleMatches, { type PossibleMatch } from "./ClaimPossibleMatches";
import { getApiError } from "@/lib/errorExtract";
import type { ClaimStageInput } from "@/lib/claimStatus";

function possibleDuplicateFrom(error: unknown) {
  const data = (error as { response?: { data?: unknown } })?.response?.data as
    { possibleDuplicate?: { claimNumber: string; name: string | null } } | undefined;
  return data?.possibleDuplicate ?? null;
}

export default function ClaimDeliveryControls({
  claim,
  staffId,
  onSent,
}: {
  claim: ClaimStageInput & { id: number };
  staffId: string;
  onSent: () => void | Promise<void>;
}) {
  const [matches, setMatches] = useState<PossibleMatch[] | null>(null);
  const [matchesBusy, setMatchesBusy] = useState(false);
  const [matchesError, setMatchesError] = useState("");
  const [blocked, setBlocked] = useState<{ claimNumber: string; name: string | null } | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const identity = `${claim.id}:${staffId}:${claim.deliveryState}`;
  const active = useRef(identity);
  useEffect(() => {
    active.current = identity;
    setMatches(null);
    setMatchesBusy(false);
    setMatchesError("");
    setBlocked(null);
    setNote("");
    setBusy(false);
    setError("");
    return () => {
      active.current = "";
    };
  }, [identity]);
  const eligible =
    claim.provider === "Claims System" &&
    claim.status === "PENDING" &&
    ["NOT_SENT", "FAILED", "UNKNOWN"].includes(claim.deliveryState ?? "") &&
    (claim.source === "STAFF" || Boolean(claim.reviewedAt));
  if (!eligible) return null;
  const unknown = claim.deliveryState === "UNKNOWN";

  const checkHistory = async () => {
    setMatchesBusy(true);
    setMatchesError("");
    try {
      const response = await api.get(`/claims/submissions/${claim.id}/possible-matches`);
      if (active.current === identity) setMatches(response.data.data);
    } catch (caught) {
      if (active.current === identity)
        setMatchesError(getApiError(caught)?.message || "Claims Portal history is unavailable.");
    } finally {
      if (active.current === identity) setMatchesBusy(false);
    }
  };

  const send = async (override: boolean) => {
    setBusy(true);
    setError("");
    setBlocked(null);
    try {
      await api.post(
        `/claims/submissions/${claim.id}/send`,
        unknown
          ? override
            ? { historyChecked: true, confirmNoDuplicate: true, note: note.trim() }
            : { historyChecked: true }
          : {},
      );
      if (active.current === identity) await onSent();
    } catch (caught) {
      if (active.current === identity) {
        const duplicate = possibleDuplicateFrom(caught);
        if (duplicate) setBlocked(duplicate);
        else setError(getApiError(caught)?.message || "Delivery could not be started.");
      }
    } finally {
      if (active.current === identity) setBusy(false);
    }
  };

  return (
    <div className="mb-4">
      {unknown && (
        <>
          <p className="text-sm text-text-muted">
            The claim may already have arrived. Check history before retrying. This reduces
            duplicate risk but cannot guarantee insurer-side deduplication.
          </p>
          <div className="my-3">
            <Button
              variant="secondary"
              size="sm"
              loading={matchesBusy}
              onClick={() => void checkHistory()}
            >
              Check Claims Portal history
            </Button>
          </div>
          {matchesError && <Alert tone="warning">{matchesError}</Alert>}
          {matches && (
            <ClaimPossibleMatches claimId={claim.id} matches={matches} onLinked={onSent} />
          )}
          {blocked && (
            <div className="mt-3 space-y-2 rounded-lg border border-warning-border bg-warning-soft p-3">
              <p className="text-sm font-semibold text-text-strong">
                Claims Portal history shows an active claim for{" "}
                {blocked.name ?? "a similarly named person"} ({blocked.claimNumber}). If you've
                confirmed with the insurer that this is a different claim, link it above if it's
                listed, or explain why below and confirm.
              </p>
              <label className="block text-xs font-bold text-text-strong" htmlFor="duplicate-note">
                Why isn't this the same claim?
              </label>
              <textarea
                id="duplicate-note"
                className="w-full rounded-lg border border-border-default p-2 text-sm"
                rows={2}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="e.g. Confirmed with the insurer by phone -- that claim belongs to a different member with the same name."
              />
              <Button
                variant="secondary"
                size="sm"
                loading={busy}
                disabled={note.trim().length < 3}
                onClick={() => void send(true)}
              >
                None of these match -- confirm and retry
              </Button>
            </div>
          )}
        </>
      )}
      <Button
        loading={busy}
        variant={unknown ? "secondary" : "primary"}
        disabled={unknown && (!matches || Boolean(blocked))}
        onClick={() => void send(false)}
        className="mt-3"
      >
        {claim.deliveryState === "NOT_SENT" ? "Send saved claim" : "Retry submission"}
      </Button>
      {error && <Alert tone="error">{error}</Alert>}
    </div>
  );
}
