import api from "@/lib/api";
import { getApiError } from "@/lib/errorExtract";
import { useState, type FormEvent } from "react";
import { inputClasses, labelClasses } from "./MemberHome.shared";

// Email changes apply immediately — no staff review — because the address is only used to reach
// the member (password resets, notices), not as part of the membership record.
export function MemberEmailForm({
  currentEmail,
  onClose,
  onSaved,
}: {
  currentEmail: string | null;
  onClose: () => void;
  onSaved: (email: string) => void;
}) {
  const [email, setEmail] = useState(currentEmail ?? "");
  const [currentPassword, setCurrentPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const changed = email.trim().toLowerCase() !== (currentEmail ?? "").toLowerCase();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!changed) return;
    setBusy(true);
    setError("");
    try {
      const res = await api.patch("/member-portal/email", {
        email: email.trim(),
        currentPassword,
      });
      onSaved(res.data.data.email);
      onClose();
    } catch (err: unknown) {
      setError(getApiError(err)?.message || "Unable to update your email address.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="border-t border-border-default px-5 py-5 sm:px-6">
      <div className="mb-4">
        <h3 className="text-base font-bold text-text-strong">Update email address</h3>
        <p className="mt-0.5 text-xs text-text-muted">
          This takes effect immediately. Password reset links will be sent to the new address.
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="member-email" className={labelClasses}>
            New email address
          </label>
          <input
            id="member-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className={inputClasses}
            maxLength={254}
            required
          />
        </div>
        <div>
          <label htmlFor="member-email-password" className={labelClasses}>
            Current password
          </label>
          <input
            id="member-email-password"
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
          {busy ? "Saving…" : "Save email"}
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
