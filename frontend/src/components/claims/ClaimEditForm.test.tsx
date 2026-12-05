import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import ClaimEditForm from "./ClaimEditForm";
import api from "@/lib/api";
vi.mock("@/lib/api", () => ({ default: { get: vi.fn(), patch: vi.fn() } }));

const baseClaim = {
  id: 1,
  claimType: "HOSPITALIZATION" as const,
  provider: "Claims System",
  status: "PENDING",
  deliveryState: "UNKNOWN",
  source: "STAFF" as const,
  reviewedAt: null,
  claimantIdNumber: "GHA-000000000-0",
  claimantContact: { fullName: "Gloria Adubea", nationality: "Ghanaian" },
  claimDetails: {
    subjectName: "Gloria Adubea",
    hospitalName: "Test Hospital",
    admissionDate: "2026-08-01T00:00:00.000Z",
    dischargeDate: "2026-08-12",
    reason: "Test reason",
  },
  paymentDetails: {},
  notes: null,
};

beforeEach(() => {
  vi.mocked(api.get).mockReset();
  vi.mocked(api.patch).mockReset();
});

it("is not shown once a claim is no longer in a correctable state", () => {
  render(<ClaimEditForm claim={{ ...baseClaim, deliveryState: "ACCEPTED" }} onSaved={vi.fn()} />);
  expect(screen.queryByRole("button", { name: "Edit claim details" })).not.toBeInTheDocument();
});

it("prefills the form from the claim's stored data and saves the correction", async () => {
  vi.mocked(api.patch).mockResolvedValue({});
  const onSaved = vi.fn();
  render(<ClaimEditForm claim={baseClaim} onSaved={onSaved} />);
  await userEvent.click(screen.getByRole("button", { name: "Edit claim details" }));
  expect(screen.getByLabelText(/Mobile number/)).toHaveValue("");
  expect(screen.getByLabelText(/Name of affected member/)).toHaveValue("Gloria Adubea");
  await userEvent.type(screen.getByLabelText(/Mobile number/), "0244000000");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(api.patch).toHaveBeenCalledWith("/claims/submissions/1", {
    claimType: "HOSPITALIZATION",
    claimantIdNumber: "GHA-000000000-0",
    claimantContact: {
      fullName: "Gloria Adubea",
      primaryPhone: "0244000000",
      nationality: "Ghanaian",
      email: "",
      gpsAddress: "",
      residentialAddress: "",
    },
    claimDetails: {
      subjectName: "Gloria Adubea",
      hospitalName: "Test Hospital",
      admissionDate: "2026-08-01",
      dischargeDate: "2026-08-12",
      reason: "Test reason",
    },
    paymentDetails: {},
    notes: "",
  });
});

it("shows the server error and keeps the form open when saving fails", async () => {
  vi.mocked(api.patch).mockRejectedValue({
    response: { data: { message: "Review the claim details" } },
  });
  render(<ClaimEditForm claim={baseClaim} onSaved={vi.fn()} />);
  await userEvent.click(screen.getByRole("button", { name: "Edit claim details" }));
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await screen.findByText("Review the claim details");
  expect(screen.getByRole("button", { name: "Save changes" })).toBeInTheDocument();
});
