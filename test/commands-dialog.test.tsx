// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { CommandsDialog } from "@/components/Commands/CommandsDialog";

const mocks = vi.hoisted(() => ({
  writeMutateAsync: vi.fn(),
  deleteMutateAsync: vi.fn(),
  fetchSkill: vi.fn(),
}));

vi.mock("@/data/skills", () => ({
  useSkillProviders: () => ({
    data: [{ id: "claude", name: "Claude Code" }],
  }),
  useSkills: () => ({
    data: [{ name: "review", description: "" }],
  }),
  useWriteSkill: () => ({
    mutateAsync: mocks.writeMutateAsync,
    isPending: false,
  }),
  useDeleteSkill: () => ({
    mutateAsync: mocks.deleteMutateAsync,
  }),
  fetchSkill: mocks.fetchSkill,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("CommandsDialog", () => {
  it("refuses Create when the command already exists", async () => {
    mocks.writeMutateAsync.mockResolvedValue({});
    render(<CommandsDialog open onOpenChange={() => {}} />);

    fireEvent.change(
      screen.getByPlaceholderText("command-name (becomes /command-name)"),
      { target: { value: "/Review" } }
    );
    fireEvent.change(
      screen.getByPlaceholderText(
        "The prompt this command runs. Use $ARGUMENTS for what the user types after it."
      ),
      { target: { value: "new body" } }
    );
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    expect(await screen.findByText(/already exists/i)).toBeTruthy();
    expect(mocks.writeMutateAsync).not.toHaveBeenCalled();
  });

  it("saves changes to an existing command opened from the list", async () => {
    mocks.fetchSkill.mockResolvedValue({
      name: "review",
      description: "",
      body: "old",
    });
    mocks.writeMutateAsync.mockResolvedValue({});
    render(<CommandsDialog open onOpenChange={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "/review" }));
    const bodyInput = await screen.findByDisplayValue("old");
    fireEvent.change(bodyInput, { target: { value: "updated body" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(mocks.writeMutateAsync).toHaveBeenCalledTimes(1)
    );
    expect(mocks.writeMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "claude",
        name: "review",
        body: "updated body",
      })
    );
  });
});
