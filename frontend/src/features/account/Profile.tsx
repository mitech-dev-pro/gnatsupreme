import Button from "@/components/ui/Button";
import { Alert } from "@/components/ui/Feedback";
import { InputField } from "@/components/ui/FormField";
import PageHeader from "@/components/ui/PageHeader";
import api from "@/lib/api";
import { getApiError } from "@/lib/errorExtract";
import { formatRole, initials } from "@/lib/roleLabel";
import { useEffect, useState, type FormEvent } from "react";

type StaffProfile = {
  id: number;
  fullName: string;
  email: string;
  role: string;
  createdAt: string;
  region: { id: number; name: string } | null;
  district: { id: number; name: string } | null;
};

type FieldErrors = Partial<Record<"currentPassword" | "newPassword" | "confirmPassword", string>>;

function scopeLabel(profile: StaffProfile) {
  if (profile.district) return `${profile.district.name} district`;
  if (profile.region) return `${profile.region.name} region`;
  return "National";
}

export default function Profile() {
  const [profile, setProfile] = useState<StaffProfile | null>(null);
  const [loadError, setLoadError] = useState("");

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    api
      .get("/auth/profile", { signal: controller.signal })
      .then((res) => setProfile(res.data.data))
      .catch((err: unknown) => {
        if (!controller.signal.aborted)
          setLoadError(getApiError(err)?.message || "Your profile could not be loaded.");
      });
    return () => controller.abort();
  }, []);

  const changePassword = async (event: FormEvent) => {
    event.preventDefault();
    setError("");
    setSuccess("");
    if (newPassword !== confirmPassword) {
      setFieldErrors({ confirmPassword: "Passwords do not match" });
      return;
    }
    setFieldErrors({});
    setSaving(true);
    try {
      await api.patch("/auth/password", { currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setSuccess("Password updated. Your other sessions were signed out.");
    } catch (err: unknown) {
      const apiError = getApiError(err);
      const errors: FieldErrors = {};
      for (const item of apiError?.errors ?? []) {
        if (item.field === "currentPassword" || item.field === "newPassword") {
          errors[item.field] ??= item.message;
        }
      }
      setFieldErrors(errors);
      if (Object.keys(errors).length === 0)
        setError(apiError?.message || "Unable to update your password.");
    } finally {
      setSaving(false);
    }
  };

  if (loadError) {
    return (
      <div className="rounded-xl border border-border-default bg-white p-6 text-sm text-danger">
        {loadError}
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="rounded-xl border border-border-default bg-white p-6 text-sm text-text-muted">
        Loading your profile…
      </div>
    );
  }

  return (
    <div className="max-w-3xl">
      <PageHeader
        title="My Profile"
        description="Your staff account details and sign-in password."
      />

      <section
        aria-labelledby="profile-details-title"
        className="mb-5 rounded-xl border border-border-default bg-white"
      >
        <div className="flex items-center gap-4 border-b border-border-default px-6 py-5">
          <div className="flex size-12 shrink-0 items-center justify-center rounded-full bg-action-primary text-base font-bold text-white">
            {initials(profile.fullName)}
          </div>
          <div className="min-w-0">
            <h2
              id="profile-details-title"
              className="wrap-anywhere text-lg font-extrabold text-text-strong"
            >
              {profile.fullName}
            </h2>
            <p className="text-sm text-text-muted">{formatRole(profile.role)}</p>
          </div>
        </div>
        <dl className="divide-y divide-border-default px-6">
          {[
            ["Email address", profile.email],
            ["Role", formatRole(profile.role)],
            ["Access scope", scopeLabel(profile)],
            [
              "Account created",
              new Date(profile.createdAt).toLocaleDateString(undefined, {
                year: "numeric",
                month: "short",
                day: "numeric",
              }),
            ],
          ].map(([label, value]) => (
            <div key={label} className="grid gap-1 py-3 sm:grid-cols-[180px_1fr]">
              <dt className="text-xs text-text-muted">{label}</dt>
              <dd className="wrap-anywhere text-sm font-semibold text-ink">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="px-6 pb-5 text-xs text-text-muted">
          To change your name, email, role or scope, ask a national administrator.
        </p>
      </section>

      <section
        aria-labelledby="profile-password-title"
        className="rounded-xl border border-border-default bg-white px-6 py-5"
      >
        <h2 id="profile-password-title" className="text-base font-bold text-text-strong">
          Change password
        </h2>
        <p className="mt-0.5 mb-4 text-xs text-text-muted">
          At least 12 characters with upper and lowercase letters, a number and a special character.
          Other signed-in sessions will be signed out.
        </p>
        <form onSubmit={changePassword} className="grid gap-4">
          <InputField
            label="Current password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            error={fieldErrors.currentPassword}
            required
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <InputField
              label="New password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              error={fieldErrors.newPassword}
              minLength={12}
              maxLength={128}
              required
            />
            <InputField
              label="Confirm new password"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              error={fieldErrors.confirmPassword}
              required
            />
          </div>
          {error && <Alert tone="error">{error}</Alert>}
          {success && <Alert tone="success">{success}</Alert>}
          <div>
            <Button type="submit" loading={saving} loadingLabel="Updating…">
              Update password
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}
