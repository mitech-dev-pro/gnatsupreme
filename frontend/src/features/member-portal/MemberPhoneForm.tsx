import api from "@/lib/api";
import { getApiError } from "@/lib/errorExtract";
import { useState, type FormEvent } from "react";
import { inputClasses, labelClasses } from "./MemberHome.shared";

// Phone changes apply immediately — no staff review — unlike fullName/ghanaCardId/school, which
// still go through a MEMBER_DETAILS change request. See workflow.schemas.ts's
// memberDetailsChangeSchema for why.
export function MemberPhoneForm({
  currentPhone,
  onClose,
  onSaved,
}: {
  currentPhone: string | null;
  onClose: () => void;
  onSaved: (phone: string) => void;
}) {
  const [phone, setPhone] = useState(currentPhone ?? "");
  const [currentPassword, setCurrentPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const changed = phone.trim() !== (currentPhone ?? "");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!changed) return;
    setBusy(true);
    setError("");
    try {
      const res = await api.patch("/member-portal/phone", {
        phone: phone.trim(),
        currentPassword,
      });
      onSaved(res.data.data.phone);
      onClose();
    } catch (err: unknown) {
      setError(getApiError(err)?.message || "Unable to update your phone number.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="border-t border-border-default px-5 py-5 sm:px-6">
      <div className="mb-4">
        <h3 className="text-base font-bold text-text-strong">Update phone number</h3>
        <p className="mt-0.5 text-xs text-text-muted">
          This takes effect immediately and will need to be reverified.
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="member-phone" className={labelClasses}>
            New phone number
          </label>
          <input
            id="member-phone"
            type="tel"
            autoComplete="tel"
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
            className={inputClasses}
            maxLength={30}
            required
          />
        </div>
        <div>
          <label htmlFor="member-phone-password" className={labelClasses}>
            Current password
          </label>
          <input
            id="member-phone-password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            className={inputClasses}
            maxLength={128}
          />
        </div>
      </div>
      {error && (
        <div
          role="alert"
          className="mt-4 rounded-lg bg-danger-soft px-3 py-2 text-xs font-semibold text-danger"
        >
          {error}
        </div>
      )}
      <div className="mt-4 flex flex-wrap gap-2">
        <button
          type="submit"
          disabled={busy || !changed}
          className="min-h-10 rounded-lg bg-action-primary px-4 text-xs font-bold text-white disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? "Saving…" : "Save phone"}
        </button>
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          className="min-h-10 rounded-lg border border-border-default px-4 text-xs font-semibold text-text-strong"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
