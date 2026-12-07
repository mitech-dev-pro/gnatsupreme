import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import Button from "@/components/ui/Button";
import Dropdown from "@/components/ui/Dropdown";
import { Alert } from "@/components/ui/Feedback";
import { InputField } from "@/components/ui/FormField";
import PageHeader from "@/components/ui/PageHeader";
import api from "@/lib/api";
import { getApiError } from "@/lib/errorExtract";
import { useDistricts } from "@/lib/useDistricts";

type CreatedMember = { id: number; fullName: string; controllerId: string };

export default function QuickAddMember() {
  const navigate = useNavigate();
  const { districts, loading: districtsLoading } = useDistricts();
  const groupedDistricts = Array.from(
    districts.reduce((map, district) => {
      const list = map.get(district.region.name) ?? [];
      list.push(district);
      map.set(district.region.name, list);
      return map;
    }, new Map<string, typeof districts>()),
  ).map(([region, items]) => ({ region, districts: items }));

  const [controllerId, setControllerId] = useState("");
  const [fullName, setFullName] = useState("");
  const [school, setSchool] = useState("");
  const [districtId, setDistrictId] = useState("");
  const [ghanaCardId, setGhanaCardId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<CreatedMember | null>(null);

  const canSubmit = controllerId.trim() && fullName.trim() && school.trim();

  const submit = async () => {
    if (!canSubmit || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await api.post("/members", {
        quickAdd: true,
        controllerId: controllerId.trim(),
        fullName: fullName.trim(),
        school: school.trim(),
        districtId: districtId ? Number(districtId) : undefined,
        ghanaCardId: ghanaCardId.trim() || undefined,
      });
      setCreated(res.data.data);
    } catch (err: unknown) {
      setError(
        getApiError(err)
          ?.errors?.map((i) => i.message)
          .join(" ") ||
          getApiError(err)?.message ||
          "Unable to enroll this member.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  if (created)
    return (
      <main className="mx-auto max-w-2xl p-6">
        <PageHeader
          eyebrow="Member administration"
          title="Member added"
          description={`${created.fullName} was enrolled with only the basics on file.`}
        />
        <Alert tone="success">
          Controller ID {created.controllerId}. They'll still need gender, a beneficiary, and (if
          missing) a Ghana Card ID before their membership can be approved — either filled in later
          from the member's own record, or by the member themselves once they sign in.
        </Alert>
        <div className="mt-4 flex flex-wrap gap-2">
          <Link to={`/members/${created.id}`}>
            <Button variant="primary">View member</Button>
          </Link>
          <Button
            variant="secondary"
            onClick={() => {
              setCreated(null);
              setControllerId("");
              setFullName("");
              setSchool("");
              setDistrictId("");
              setGhanaCardId("");
            }}
          >
            Add another
          </Button>
        </div>
      </main>
    );

  return (
    <main className="mx-auto max-w-2xl p-6">
      <Link to="/members/new" className="mb-3 inline-block text-[12.5px] font-semibold">
        ← Full enrollment instead
      </Link>
      <PageHeader
        eyebrow="Member administration"
        title="Quick add"
        description="Enroll a member from only what's on hand right now -- the same fields a Report 20 row carries. Everything else (gender, beneficiary, Ghana Card ID if missing) can be completed later, either by staff or by the member once they sign in."
      />
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <InputField
          label="Controller ID"
          value={controllerId}
          onChange={(event) => setControllerId(event.target.value)}
          required
          hint="4 to 20 letters/digits."
        />
        <InputField
          label="Full name"
          value={fullName}
          onChange={(event) => setFullName(event.target.value)}
          required
        />
        <InputField
          label="School"
          value={school}
          onChange={(event) => setSchool(event.target.value)}
          required
        />
        <div>
          <label
            htmlFor="quick-add-district"
            className="mb-1.5 block text-[11.5px] font-bold text-text-strong"
          >
            District
          </label>
          <Dropdown
            id="quick-add-district"
            value={districtId}
            disabled={districtsLoading}
            onChange={setDistrictId}
            placeholder={districtsLoading ? "Loading districts…" : "Select a district (optional)"}
            isOptional
            groups={groupedDistricts.map((group) => ({
              label: group.region,
              options: group.districts.map((item) => ({
                value: String(item.id),
                label: item.name,
              })),
            }))}
          />
        </div>
        <InputField
          label="Ghana Card ID"
          value={ghanaCardId}
          onChange={(event) => setGhanaCardId(event.target.value)}
          placeholder="GHA-000000000-0 (optional)"
        />
        {error && <Alert tone="error">{error}</Alert>}
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            disabled={!canSubmit}
            loading={submitting}
            loadingLabel="Enrolling…"
          >
            Enroll member
          </Button>
          <Button variant="secondary" onClick={() => navigate("/members")}>
            Cancel
          </Button>
        </div>
      </form>
    </main>
  );
}
