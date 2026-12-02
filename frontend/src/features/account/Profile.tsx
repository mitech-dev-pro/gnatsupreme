import Button from "@/components/ui/Button";
import { Alert } from "@/components/ui/Feedback";
import { InputField } from "@/components/ui/FormField";
import PageHeader from "@/components/ui/PageHeader";
import api from "@/lib/api";
import { useAuth } from "@/lib/AuthContext";
import { getApiError, type ApiErrorBody } from "@/lib/errorExtract";
import { formatRole, initials } from "@/lib/roleLabel";
import { useEffect, useState, type FormEvent } from "react";

type Named = { id: number; name: string };
type StaffProfile = {
  id: number;
  fullName: string;
  email: string | null;
  phone: string | null;
  role: string;
  createdAt: string;
  regions: Named[];
  districts: Named[];
};

function scopeLabel(profile: StaffProfile) {
  if (profile.districts.length) return profile.districts.map((d) => d.name).join(", ");
  if (profile.regions.length) return profile.regions.map((r) => r.name).join(", ");
  return "National";
}

function fieldErrors(apiError: ApiErrorBody, fields: string[]) {
  const errors: Record<string, string> = {};
  for (const item of apiError.errors ?? []) {
    if (item.field && item.message && fields.includes(item.field)) {
      errors[item.field] ??= item.message;
    }
  }
  return errors;
}

export default function Profile() {
  const { setEmail, updateProfile } = useAuth();
  const [profile, setProfile] = useState<StaffProfile | null>(null);
  const [loadError, setLoadError] = useState("");

  const [editingDetails, setEditingDetails] = useState(false);
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [detailsPassword, setDetailsPassword] = useState("");
  const [detailsErrors, setDetailsErrors] = useState<Record<string, string>>({});
  const [detailsError, setDetailsError] = useState("");
  const [detailsSuccess, setDetailsSuccess] = useState("");
  const [savingDetails, setSavingDetails] = useState(false);

  const [editingEmail, setEditingEmail] = useState(false);
  const [newEmail, setNewEmail] = useState("");
  const [confirmEmail, setConfirmEmail] = useState("");
  const [emailPassword, setEmailPassword] = useState("");
  const [emailErrors, setEmailErrors] = useState<Record<string, string>>({});
  const [emailError, setEmailError] = useState("");
  const [emailSuccess, setEmailSuccess] = useState("");
  const [savingEmail, setSavingEmail] = useState(false);

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordErrors, setPasswordErrors] = useState<Record<string, string>>({});
  const [passwordError, setPasswordError] = useState("");
  const [passwordSuccess, setPasswordSuccess] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api
      .get("/auth/profile", { signal: controller.signal })
      .then((res) => setProfile(res.data.data))
      .catch((err: unknown) => {
        if (!controller.signal.aborted)
          setLoadError(getApiError(err).message || "Your profile could not be loaded.");
      });
    return () => controller.abort();
  }, []);

  const openDetailsForm = () => {
    if (!profile) return;
    setFullName(profile.fullName);
    setPhone(profile.phone ?? "");
    setDetailsPassword("");
    setDetailsErrors({});
    setDetailsError("");
    setDetailsSuccess("");
    setEditingDetails(true);
  };

  const phoneChanged = profile !== null && phone.trim() !== (profile.phone ?? "");
  const nameChanged = profile !== null && fullName.trim() !== profile.fullName;

  const saveDetails = async (event: FormEvent) => {
    event.preventDefault();
    if (!nameChanged && !phoneChanged) {
      setEditingDetails(false);
      return;
    }
    setDetailsErrors({});
    setDetailsError("");
    setSavingDetails(true);
    try {
      const user = await updateProfile({
        ...(nameChanged ? { fullName: fullName.trim() } : {}),
        ...(phoneChanged ? { phone: phone.trim() || null, currentPassword: detailsPassword } : {}),
      });
      setProfile((current) =>
        current
          ? {
              ...current,
              fullName: user.fullName,
              phone: user.phone,
            }
          : current,
      );
      setEditingDetails(false);
      setDetailsSuccess("Your details were updated.");
    } catch (err: unknown) {
      const apiError = getApiError(err);
      const errors = fieldErrors(apiError, ["fullName", "phone", "currentPassword"]);
      setDetailsErrors(errors);
      if (Object.keys(errors).length === 0)
        setDetailsError(apiError.message || "Unable to update your details.");
    } finally {
      setSavingDetails(false);
    }
  };

  const closeEmailForm = () => {
    setEditingEmail(false);
    setNewEmail("");
    setConfirmEmail("");
    setEmailPassword("");
    setEmailErrors({});
    setEmailError("");
  };

  const saveEmail = async (event: FormEvent) => {
    event.preventDefault();
    setEmailError("");
    setEmailSuccess("");
    if (newEmail.trim().toLowerCase() !== confirmEmail.trim().toLowerCase()) {
      setEmailErrors({ confirmEmail: "Email addresses do not match" });
      return;
    }
    setEmailErrors({});
    setSavingEmail(true);
    try {
      const user = await setEmail({
        currentPassword: emailPassword,
        email: newEmail,
        confirmEmail,
      });
      setProfile((current) => (current ? { ...current, email: user.email } : current));
      closeEmailForm();
      setEmailSuccess("Email updated.");
    } catch (err: unknown) {
      const apiError = getApiError(err);
      const errors = fieldErrors(apiError, ["email", "confirmEmail", "currentPassword"]);
      setEmailErrors(errors);
      if (Object.keys(errors).length === 0)
        setEmailError(apiError.message || "Unable to update your email.");
    } finally {
      setSavingEmail(false);
    }
  };

  const changePassword = async (event: FormEvent) => {
    event.preventDefault();
    setPasswordError("");
    setPasswordSuccess("");
    if (newPassword !== confirmPassword) {
      setPasswordErrors({ confirmPassword: "Passwords do not match" });
      return;
    }
    setPasswordErrors({});
    setSavingPassword(true);
    try {
      await api.patch("/auth/password", { currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordSuccess("Password updated. Your other sessions were signed out.");
    } catch (err: unknown) {
      const apiError = getApiError(err);
      const errors = fieldErrors(apiError, ["currentPassword", "newPassword"]);
      setPasswordErrors(errors);
      if (Object.keys(errors).length === 0)
        setPasswordError(apiError.message || "Unable to update your password.");
    } finally {
      setSavingPassword(false);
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

  const details: [string, string][] = [
    ["Phone number", profile.phone ?? "Not provided"],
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
  ];

  return (
    <div className="max-w-3xl">
      <PageHeader
        title="My Profile"
        description="Your staff account details, email and sign-in password."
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
          {!editingDetails && (
            <Button variant="secondary" size="sm" className="ml-auto" onClick={openDetailsForm}>
              Edit details
            </Button>
          )}
        </div>
        <dl className="divide-y divide-border-default px-6">
          <div className="grid gap-1 py-3 sm:grid-cols-[180px_1fr]">
            <dt className="text-xs text-text-muted">Email address</dt>
            <dd className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm font-semibold text-ink">
              <span className="wrap-anywhere">{profile.email ?? "Not provided"}</span>
              {!editingEmail && (
                <button
                  type="button"
                  onClick={() => {
                    setEmailSuccess("");
                    setEditingEmail(true);
                  }}
                  className="text-xs font-bold text-action-primary underline-offset-2 hover:underline"
                >
                  {profile.email ? "Change" : "Add email"}
                </button>
              )}
            </dd>
          </div>
          {details.map(([label, value]) => (
            <div key={label} className="grid gap-1 py-3 sm:grid-cols-[180px_1fr]">
              <dt className="text-xs text-text-muted">{label}</dt>
              <dd className="wrap-anywhere text-sm font-semibold text-ink">{value}</dd>
            </div>
          ))}
        </dl>

        {detailsSuccess && (
          <div className="px-6 pb-3">
            <Alert tone="success">{detailsSuccess}</Alert>
          </div>
        )}

        {editingDetails && (
          <form
            onSubmit={saveDetails}
            className="grid gap-4 border-t border-border-default px-6 py-5"
          >
            <div>
              <h3 className="text-base font-bold text-text-strong">Edit your details</h3>
              <p className="mt-0.5 text-xs text-text-muted">
                Changes are saved straight away and don't need approval.
              </p>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <InputField
                label="Full name"
                autoComplete="name"
                value={fullName}
                onChange={(event) => setFullName(event.target.value)}
                error={detailsErrors.fullName}
                minLength={2}
                maxLength={120}
                required
              />
              <InputField
                label="Phone number"
                type="tel"
                autoComplete="tel"
                value={phone}
                onChange={(event) => setPhone(event.target.value)}
                error={detailsErrors.phone}
                hint="You can also sign in with this number."
                maxLength={32}
              />
            </div>
            {phoneChanged && (
              <InputField
                label="Current password"
                type="password"
                autoComplete="current-password"
                value={detailsPassword}
                onChange={(event) => setDetailsPassword(event.target.value)}
                error={detailsErrors.currentPassword}
                hint="Needed because your phone number is used to sign in."
                required
              />
            )}
            {detailsError && <Alert tone="error">{detailsError}</Alert>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" loading={savingDetails} loadingLabel="Saving…">
                Save details
              </Button>
              <Button
                variant="secondary"
                onClick={() => setEditingDetails(false)}
                disabled={savingDetails}
              >
                Cancel
              </Button>
            </div>
          </form>
        )}

        {emailSuccess && (
          <div className="px-6 pb-3">
            <Alert tone="success">{emailSuccess}</Alert>
          </div>
        )}

        {editingEmail && (
          <form
            onSubmit={saveEmail}
            className="grid gap-4 border-t border-border-default px-6 py-5"
          >
            <div>
              <h3 className="text-base font-bold text-text-strong">
                {profile.email ? "Change email address" : "Add an email address"}
              </h3>
              <p className="mt-0.5 text-xs text-text-muted">
                Takes effect immediately. You can sign in and receive password resets with it.
              </p>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <InputField
                label="New email address"
                type="email"
                autoComplete="email"
                value={newEmail}
                onChange={(event) => setNewEmail(event.target.value)}
                error={emailErrors.email}
                required
              />
              <InputField
                label="Confirm email address"
                type="email"
                autoComplete="email"
                value={confirmEmail}
                onChange={(event) => setConfirmEmail(event.target.value)}
                error={emailErrors.confirmEmail}
                required
              />
            </div>
            <InputField
              label="Current password"
              type="password"
              autoComplete="current-password"
              value={emailPassword}
              onChange={(event) => setEmailPassword(event.target.value)}
              error={emailErrors.currentPassword}
              required
            />
            {emailError && <Alert tone="error">{emailError}</Alert>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" loading={savingEmail} loadingLabel="Saving…">
                Save email
              </Button>
              <Button variant="secondary" onClick={closeEmailForm} disabled={savingEmail}>
                Cancel
              </Button>
            </div>
          </form>
        )}

        <p className="border-t border-border-default px-6 py-4 text-xs text-text-muted">
          Your role and access scope are set by a national administrator.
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
          At least 8 characters, including a number. Other signed-in sessions will be signed out.
        </p>
        <form onSubmit={changePassword} className="grid gap-4">
          <InputField
            label="Current password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            error={passwordErrors.currentPassword}
            required
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <InputField
              label="New password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
              error={passwordErrors.newPassword}
              minLength={8}
              maxLength={128}
              required
            />
            <InputField
              label="Confirm new password"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              error={passwordErrors.confirmPassword}
              required
            />
          </div>
          {passwordError && <Alert tone="error">{passwordError}</Alert>}
          {passwordSuccess && <Alert tone="success">{passwordSuccess}</Alert>}
          <div>
            <Button type="submit" loading={savingPassword} loadingLabel="Updating…">
              Update password
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}
