import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import api from "@/lib/api";
import Reports from "./Reports";

const auth = vi.hoisted(() => ({ role: "DISTRICT_ADMIN" }));
vi.mock("@/lib/AuthContext", () => ({ useAuth: () => ({ user: { role: auth.role } }) }));
vi.mock("@/lib/api", () => ({ default: { get: vi.fn() } }));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(api.get).mockReset();
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:sample"),
  });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
});

for (const role of ["SUPER_ADMIN", "NATIONAL_ADMIN", "REGIONAL_ADMIN", "DISTRICT_ADMIN"]) {
  it(`offers Registered Members to ${role} and downloads the dedicated CSV`, async () => {
    auth.role = role;
    const user = userEvent.setup();
    vi.mocked(api.get).mockResolvedValue({
      data: new Blob(["Member Name,Staff ID,District,Region,Completed Date\r\n"]),
    });
    const clicked: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push(this.download);
    });
    render(<Reports />);
    const card = screen.getByRole("heading", { name: "Registered Members" }).parentElement!
      .parentElement!;
    expect(
      within(card).getByText(/recorded completion of portal self-sign-up/),
    ).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Download CSV" }));
    await waitFor(() => expect(clicked).toEqual(["registered-members.csv"]));
    expect(api.get).toHaveBeenCalledWith("/reports/registered-members.csv", {
      responseType: "blob",
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:sample");
  });
}

it("shows a useful error after a failed download and allows retry", async () => {
  const user = userEvent.setup();
  vi.mocked(api.get).mockRejectedValue(new Error("Unavailable"));
  render(<Reports />);
  const card = screen.getByRole("heading", { name: "Registered Members" }).parentElement!
    .parentElement!;
  const button = within(card).getByRole("button", { name: "Download CSV" });
  await user.click(button);
  expect(
    await screen.findByText("Unable to download Registered Members. Try again."),
  ).toBeInTheDocument();
  expect(button).toBeEnabled();
});
