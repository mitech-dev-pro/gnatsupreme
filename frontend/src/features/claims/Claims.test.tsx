import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import api from "@/lib/api";
import Claims from "./Claims";
vi.mock("@/lib/api", () => ({ default: { get: vi.fn(), post: vi.fn() } }));
beforeEach(() => {
  vi.mocked(api.get).mockReset();
  vi.mocked(api.post).mockReset();
});
const row = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  member: { id: 1, fullName: "Test Member", controllerId: "123456" },
  provider: "Claims System",
  status: "PENDING",
  source: "STAFF",
  deliveryState: "NOT_SENT",
  reviewedAt: null,
  claimType: "HOSPITALIZATION",
  claimantName: "Test Member",
  externalClaimId: null,
  estimatedAmount: "8000",
  submittedAt: null,
  ...overrides,
});
it("hides the bulk retry action when nothing on the page is eligible", async () => {
  vi.mocked(api.get).mockImplementation(async (url) =>
    url === "/claims/drafts"
      ? { data: { data: [], pagination: { total: 0, totalPages: 1 } } }
      : {
          data: {
            data: [row(1, { deliveryState: "ACCEPTED" }), row(2, { deliveryState: "UNKNOWN" })],
            pagination: { total: 2, totalPages: 1 },
          },
        },
  );
  render(
    <MemoryRouter>
      <Claims />
    </MemoryRouter>,
  );
  await screen.findAllByText("Awaiting receipt confirmation");
  expect(screen.queryByRole("button", { name: /Retry all shown/ })).not.toBeInTheDocument();
});
it("retries only the eligible claims shown and reports the outcome", async () => {
  vi.mocked(api.get).mockImplementation(async (url) =>
    url === "/claims/drafts"
      ? { data: { data: [], pagination: { total: 0, totalPages: 1 } } }
      : {
          data: {
            data: [
              row(1, { deliveryState: "NOT_SENT" }),
              row(2, { deliveryState: "FAILED" }),
              row(3, { deliveryState: "UNKNOWN" }),
            ],
            pagination: { total: 3, totalPages: 1 },
          },
        },
  );
  vi.mocked(api.post).mockResolvedValue({
    data: { data: { requested: 2, succeeded: 2, accepted: 1, failed: 1, results: [] } },
  });
  render(
    <MemoryRouter>
      <Claims />
    </MemoryRouter>,
  );
  await screen.findAllByText("Awaiting receipt confirmation");
  await userEvent.click(screen.getByRole("button", { name: "Retry all shown (2)" }));
  await userEvent.click(screen.getByRole("button", { name: "Retry 2 claims" }));
  await waitFor(() =>
    expect(api.post).toHaveBeenCalledWith("/claims/submissions/bulk/send", { claimIds: [1, 2] }),
  );
  await screen.findByText(/1 accepted by Claims Portal, 1 still not delivered/);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
