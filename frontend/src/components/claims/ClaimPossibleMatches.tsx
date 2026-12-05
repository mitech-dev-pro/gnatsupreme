import { useState } from "react";
import api from "@/lib/api";
import Button from "@/components/ui/Button";
import { Alert } from "@/components/ui/Feedback";
import { formatCurrency } from "@/lib/currency";
import { getApiError } from "@/lib/errorExtract";

export type PossibleMatch = {
  id: string;
  claimNumber: string;
  name: string | null;
  claimDate: string | null;
  amountPayable: string | null;
  status: string;
  alreadyLinked: boolean;
  likelyMatch: boolean;
};

export default function ClaimPossibleMatches({
  claimId,
  matches,
  onLinked,
}: {
  claimId: number;
  matches: PossibleMatch[];
  onLinked: () => void | Promise<void>;
}) {
  const [linkingClaimNumber, setLinkingClaimNumber] = useState<string | null>(null);
  const [error, setError] = useState("");

  const link = async (claimNumber: string) => {
    setLinkingClaimNumber(claimNumber);
    setError("");
    try {
      await api.post(`/claims/submissions/${claimId}/link`, { externalClaimId: claimNumber });
      await onLinked();
    } catch (caught) {
      setError(getApiError(caught)?.message || "This claim could not be linked.");
    } finally {
      setLinkingClaimNumber(null);
    }
  };

  if (matches.length === 0)
    return <p className="text-xs text-text-muted">No claims returned for this member.</p>;

  return (
    <div className="overflow-x-auto">
      {error && (
        <div className="mb-2">
          <Alert tone="error">{error}</Alert>
        </div>
      )}
      <table className="w-full text-left text-xs">
        <caption className="sr-only">Claims Portal history for this member</caption>
        <thead>
          <tr>
            <th scope="col" className="p-2">
              Claim number
            </th>
            <th scope="col" className="p-2">
              Name
            </th>
            <th scope="col" className="p-2">
              Status
            </th>
            <th scope="col" className="p-2 text-right">
              Amount payable
            </th>
            <th scope="col" className="p-2" />
          </tr>
        </thead>
        <tbody>
          {matches.map((item) => (
            <tr
              key={item.id}
              className={`border-t border-border-default ${item.likelyMatch ? "bg-warning-soft" : ""}`}
            >
              <td className="p-2 font-mono">{item.claimNumber}</td>
              <td className="p-2">{item.name || "Not provided"}</td>
              <td className="p-2">{item.status}</td>
              <td className="p-2 text-right tabular-nums">
                {item.amountPayable == null
                  ? "Not provided by Claims Portal"
                  : formatCurrency(item.amountPayable)}
              </td>
              <td className="p-2 text-right whitespace-nowrap">
                {item.alreadyLinked ? (
                  <span className="text-text-muted">Already linked</span>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={linkingClaimNumber === item.claimNumber}
                    disabled={linkingClaimNumber !== null}
                    onClick={() => void link(item.claimNumber)}
                  >
                    This is the one
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
