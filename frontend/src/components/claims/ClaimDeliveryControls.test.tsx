import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import ClaimDeliveryControls from "./ClaimDeliveryControls";
import api from "@/lib/api";
vi.mock("@/lib/api", () => ({ default: { get: vi.fn(), post: vi.fn() } }));
const claim = {
  id: 1,
  provider: "Claims System",
  source: "STAFF",
  status: "PENDING",
  deliveryState: "UNKNOWN",
};
beforeEach(() => {
  vi.mocked(api.get).mockReset();
  vi.mocked(api.post).mockReset();
});
it("requires a successful history lookup before retrying is enabled", async () => {
  vi.mocked(api.get).mockResolvedValue({ data: { data: [] } });
  vi.mocked(api.post).mockResolvedValue({ data: { data: {} } });
  const onSent = vi.fn();
  render(<ClaimDeliveryControls claim={claim} staffId="123456" onSent={onSent} />);
  expect(api.get).not.toHaveBeenCalled();
  const retry = screen.getByRole("button", { name: "Retry submission" });
  expect(retry).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Check Claims Portal history" }));
  expect(api.get).toHaveBeenCalledWith("/claims/submissions/1/possible-matches");
  await waitFor(() => expect(retry).toBeEnabled());
  await userEvent.click(retry);
  await waitFor(() => expect(onSent).toHaveBeenCalledOnce());
  expect(api.post).toHaveBeenCalledWith("/claims/submissions/1/send", { historyChecked: true });
});
it("shows Claims Portal history is unavailable and keeps retry disabled when the lookup fails", async () => {
  vi.mocked(api.get).mockRejectedValue(new Error("offline"));
  render(<ClaimDeliveryControls claim={claim} staffId="123456" onSent={vi.fn()} />);
  await userEvent.click(screen.getByRole("button", { name: "Check Claims Portal history" }));
  await screen.findByText(/Claims Portal history is unavailable/);
  expect(screen.getByRole("button", { name: "Retry submission" })).toBeDisabled();
  expect(api.post).not.toHaveBeenCalled();
});
it("lists history rows and lets staff link an unmatched claim instead of resending", async () => {
  vi.mocked(api.get).mockResolvedValue({
    data: {
      data: [
        {
          id: "DC-1204-317202",
          claimNumber: "DC-1204-317202",
          name: "Mr. Mumuni Amdawaihi",
          claimDate: null,
          amountPayable: null,
          status: "Pending",
          alreadyLinked: false,
          likelyMatch: true,
        },
      ],
    },
  });
  vi.mocked(api.post).mockResolvedValue({});
  const onSent = vi.fn();
  render(<ClaimDeliveryControls claim={claim} staffId="123456" onSent={onSent} />);
  await userEvent.click(screen.getByRole("button", { name: "Check Claims Portal history" }));
  await screen.findByText("DC-1204-317202");
  await userEvent.click(screen.getByRole("button", { name: "This is the one" }));
  await waitFor(() => expect(onSent).toHaveBeenCalledOnce());
  expect(api.post).toHaveBeenCalledWith("/claims/submissions/1/link", {
    externalClaimId: "DC-1204-317202",
  });
});
it("surfaces a blocked duplicate and requires a note before the override can be sent", async () => {
  vi.mocked(api.get).mockResolvedValue({
    data: {
      data: [
        {
          id: "DC-1204-317202",
          claimNumber: "DC-1204-317202",
          name: "Mr. Mumuni Amdawaihi",
          claimDate: null,
          amountPayable: null,
          status: "Pending",
          alreadyLinked: false,
          likelyMatch: true,
        },
      ],
    },
  });
  vi.mocked(api.post).mockImplementation((url: string, body?: unknown) => {
    if (
      url === "/claims/submissions/1/send" &&
      !(body as { confirmNoDuplicate?: boolean })?.confirmNoDuplicate
    ) {
      return Promise.reject({
        response: {
          status: 409,
          data: {
            success: false,
            message: "Claims Portal history already shows an active claim.",
            possibleDuplicate: { claimNumber: "DC-1204-317202", name: "Mr. Mumuni Amdawaihi" },
          },
        },
      });
    }
    return Promise.resolve({});
  });
  const onSent = vi.fn();
  render(<ClaimDeliveryControls claim={claim} staffId="123456" onSent={onSent} />);
  await userEvent.click(screen.getByRole("button", { name: "Check Claims Portal history" }));
  await screen.findByText("DC-1204-317202");
  await userEvent.click(screen.getByRole("button", { name: "Retry submission" }));
  await screen.findByText(/Claims Portal history shows an active claim/);
  const override = screen.getByRole("button", { name: "None of these match -- confirm and retry" });
  expect(override).toBeDisabled();
  await userEvent.type(
    screen.getByLabelText("Why isn't this the same claim?"),
    "Confirmed with insurer",
  );
  expect(override).toBeEnabled();
  await userEvent.click(override);
  await waitFor(() => expect(onSent).toHaveBeenCalledOnce());
  expect(api.post).toHaveBeenLastCalledWith("/claims/submissions/1/send", {
    historyChecked: true,
    confirmNoDuplicate: true,
    note: "Confirmed with insurer",
  });
});
