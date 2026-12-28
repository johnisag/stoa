// @vitest-environment jsdom
/**
 * Shared triggerless-dialog opener focus helper (useDialogOpenerFocus):
 * - leaves focus alone when another owner/modal holds it;
 * - resolves a menu item's trigger and never focuses controls in an inert
 *   (closed) drawer, falling back to the drawer trigger instead;
 * - survives a nested modal suspension (FolderPicker pattern) without
 *   stealing from the child modal or losing the original opener.
 * Also verifies the hook is wired on QuickSwitcher, ShortcutsHelp, StoaGuide,
 * and ProjectSettingsDialog with real Radix dialogs in jsdom.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useDialogOpenerFocus } from "@/hooks/useDialogOpenerFocus";
import { QuickSwitcher } from "@/components/QuickSwitcher";
import { ShortcutsHelp } from "@/components/ShortcutsHelp";
import { StoaGuide } from "@/components/StoaGuide";
import { ProjectSettingsDialog } from "@/components/Projects/ProjectSettingsDialog";
import type { Project } from "@/lib/projects";

vi.mock("@/data/code-search", () => ({
  useRipgrepAvailable: () => ({ data: false }),
}));

vi.mock("@/data/projects", () => ({
  useUpdateProject: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));

vi.mock("@/data/sessions", () => ({
  useCreateSession: () => ({
    mutate: vi.fn(),
    reset: vi.fn(),
    isPending: false,
    isSuccess: false,
    error: null,
  }),
}));

import { NewSessionDialog } from "@/components/NewSessionDialog";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ isGitRepo: false })))
  );
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function BasicDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const onCloseAutoFocus = useDialogOpenerFocus(open);
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        aria-describedby={undefined}
      >
        <DialogTitle>Test dialog</DialogTitle>
      </DialogContent>
    </Dialog>
  );
}

async function waitGone() {
  await waitFor(() =>
    expect(
      document.querySelectorAll(
        '[data-slot="dialog-content"][data-state="open"]'
      )
    ).toHaveLength(0)
  );
}

describe("useDialogOpenerFocus", () => {
  it("does not steal focus from a follow-up modal that opened as this one closed", async () => {
    function Swap() {
      const [aOpen, setAOpen] = useState(false);
      const [bOpen, setBOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setAOpen(true)}>
            open A
          </button>
          <BasicDialog
            open={aOpen}
            onClose={() => {
              setAOpen(false);
              setBOpen(true);
            }}
          />
          <Dialog open={bOpen} onOpenChange={setBOpen}>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Dialog B</DialogTitle>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<Swap />);
    const openerA = screen.getByRole("button", { name: "open A" });
    openerA.focus();
    fireEvent.click(openerA);
    const dialogA = await screen.findByRole("dialog", { name: "Test dialog" });
    fireEvent.keyDown(dialogA, { key: "Escape", code: "Escape" });

    const dialogB = await screen.findByRole("dialog", { name: "Dialog B" });
    await waitFor(() =>
      expect(dialogB.contains(document.activeElement)).toBe(true)
    );
    // Let any late close-focus timers settle; focus must stay in Dialog B.
    await new Promise((r) => setTimeout(r, 30));
    expect(dialogB.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(openerA);
  });

  it("does not move focus to the opener when another open modal still exists", async () => {
    function OtherModalOpen() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            open A
          </button>
          <BasicDialog open={open} onClose={() => setOpen(false)} />
          {/* Another open modal dialog present in the document (non-Radix
              stand-in so it does not aria-hide BasicDialog or run a second
              competing FocusScope). */}
          <div
            role="dialog"
            aria-label="Still open"
            data-slot="dialog-content"
            data-state="open"
          />
        </>
      );
    }
    render(<OtherModalOpen />);
    const openerA = screen.getByRole("button", { name: "open A" });
    openerA.focus();
    fireEvent.click(openerA);
    const dialogA = await screen.findByRole("dialog", { name: "Test dialog" });
    await waitFor(() =>
      expect(dialogA.contains(document.activeElement)).toBe(true)
    );
    // Simulate focus dropping to body while another modal stays open.
    (document.activeElement as HTMLElement | null)?.blur();
    document.body.focus();
    fireEvent.keyDown(dialogA, { key: "Escape", code: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Test dialog" })).toBeNull()
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(document.activeElement).toBe(document.body);
    expect(document.activeElement).not.toBe(openerA);
  });

  it("returns focus to a closing menu's trigger rather than the unmounted item", async () => {
    function FromMenu() {
      const [open, setOpen] = useState(false);
      const [menuMounted, setMenuMounted] = useState(true);
      return (
        <>
          <button
            type="button"
            id="menu-trigger"
            onClick={() => setMenuMounted(true)}
          >
            Project actions
          </button>
          {menuMounted && (
            <div role="menu" aria-labelledby="menu-trigger">
              <div
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  // Non-deferred menu item action (like ProjectCard onEdit).
                  setOpen(true);
                  setMenuMounted(false);
                }}
              >
                Project settings
              </div>
            </div>
          )}
          <BasicDialog open={open} onClose={() => setOpen(false)} />
        </>
      );
    }
    const { container } = render(<FromMenu />);
    const item = container.querySelector<HTMLElement>('[role="menuitem"]')!;
    item.focus();
    fireEvent.click(item);
    const dialog = await screen.findByRole("dialog", { name: "Test dialog" });
    expect(container.querySelector('[role="menuitem"]')).toBeNull();

    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    await waitGone();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Project actions" })
      )
    );
  });

  it("never focuses controls inside a closed (inert) drawer and uses the drawer trigger fallback", async () => {
    function FromDrawer() {
      const [dialogOpen, setDialogOpen] = useState(false);
      const [drawerOpen, setDrawerOpen] = useState(true);
      return (
        <>
          <button
            type="button"
            aria-label="Open sessions sidebar"
            onClick={() => setDrawerOpen(true)}
          >
            Menu
          </button>
          <aside
            role="dialog"
            aria-label="Sessions"
            aria-modal={drawerOpen ? true : undefined}
            inert={!drawerOpen}
          >
            <button
              type="button"
              onClick={() => {
                setDialogOpen(true);
                setDrawerOpen(false);
              }}
            >
              New session in drawer
            </button>
          </aside>
          <BasicDialog open={dialogOpen} onClose={() => setDialogOpen(false)} />
        </>
      );
    }
    render(<FromDrawer />);
    const inDrawer = screen.getByRole("button", {
      name: "New session in drawer",
      hidden: true,
    });
    inDrawer.focus();
    fireEvent.click(inDrawer);

    const dialog = await screen.findByRole("dialog", { name: "Test dialog" });
    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    await waitGone();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Open sessions sidebar" })
      )
    );
    expect(inDrawer.closest("aside")?.hasAttribute("inert")).toBe(true);
  });

  it("does not steal focus from a suspending child modal and keeps the original opener", async () => {
    function Suspended() {
      const [open, setOpen] = useState(false);
      const [pickerOpen, setPickerOpen] = useState(false);
      const onCloseAutoFocus = useDialogOpenerFocus(open);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Outer opener
          </button>
          <Dialog
            open={open && !pickerOpen}
            onOpenChange={(o) => !o && setOpen(false)}
          >
            <DialogContent
              onCloseAutoFocus={onCloseAutoFocus}
              aria-describedby={undefined}
            >
              <DialogTitle>Parent dialog</DialogTitle>
              <button type="button" onClick={() => setPickerOpen(true)}>
                Browse folder
              </button>
            </DialogContent>
          </Dialog>
          <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Select Folder</DialogTitle>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    render(<Suspended />);
    const outerOpener = screen.getByRole("button", { name: "Outer opener" });
    outerOpener.focus();
    fireEvent.click(outerOpener);

    fireEvent.click(
      await screen.findByRole("button", { name: "Browse folder" })
    );
    const picker = await screen.findByRole("dialog", { name: "Select Folder" });
    await waitFor(() =>
      expect(picker.contains(document.activeElement)).toBe(true)
    );
    // Give the suspended parent's late close-focus timer a chance to run.
    await new Promise((r) => setTimeout(r, 30));
    expect(picker.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(picker, { key: "Escape", code: "Escape" });
    const parent = await screen.findByRole("dialog", { name: "Parent dialog" });
    await waitFor(() =>
      expect(parent.contains(document.activeElement)).toBe(true)
    );
    fireEvent.keyDown(parent, { key: "Escape", code: "Escape" });
    await waitGone();
    await waitFor(() => expect(document.activeElement).toBe(outerOpener));
  });

  it("inherits the external opener across a QuickSwitcher -> NewSessionDialog handoff", async () => {
    function Handoff() {
      const [qsOpen, setQsOpen] = useState(false);
      const [nsOpen, setNsOpen] = useState(false);
      const [client] = useState(
        () =>
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
          })
      );
      return (
        <QueryClientProvider client={client}>
          <button
            type="button"
            onClick={() => {
              setQsOpen(true);
              setNsOpen(false);
            }}
          >
            Original palette opener
          </button>
          <QuickSwitcher
            sessions={[]}
            open={qsOpen}
            onOpenChange={setQsOpen}
            onSelectSession={vi.fn()}
            onNewSession={() => setNsOpen(true)}
          />
          <NewSessionDialog
            open={nsOpen}
            projects={[]}
            onClose={() => setNsOpen(false)}
            onCreated={vi.fn()}
          />
        </QueryClientProvider>
      );
    }
    render(<Handoff />);
    const opener = screen.getByRole("button", {
      name: "Original palette opener",
    });
    opener.focus();
    fireEvent.click(opener);
    const palette = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(palette.contains(document.activeElement)).toBe(true)
    );

    // QuickSwitcher closes and NewSessionDialog opens in the same commit.
    fireEvent.click(screen.getByRole("button", { name: "New Session" }));
    const newSession = await screen.findByRole("dialog", {
      name: "New Session",
    });
    await waitFor(() =>
      expect(newSession.contains(document.activeElement)).toBe(true)
    );
    // QuickSwitcher's own close focus must not steal focus back from New Session.
    await new Promise((r) => setTimeout(r, 30));
    expect(newSession.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(newSession, { key: "Escape", code: "Escape" });
    await waitGone();
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("ProjectSettingsDialog restores the opener when close also clears project to null", async () => {
    function ProductionClose() {
      const [proj, setProj] = useState<Project | null>(null);
      return (
        <>
          <button type="button" onClick={() => setProj(project)}>
            Edit project opener
          </button>
          <ProjectSettingsDialog
            project={proj}
            open={proj !== null}
            onClose={() => setProj(null)}
            onSave={() => setProj(null)}
          />
        </>
      );
    }
    render(<ProductionClose />);
    const opener = screen.getByRole("button", {
      name: "Edit project opener",
    });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog", {
      name: "Project Settings",
    });
    fireEvent.click(
      Array.from(dialog.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Cancel"
      )!
    );
    await waitGone();
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
});

const project: Project = {
  id: "p1",
  name: "Alpha",
  directory: "/work/alpha",
  created_at: "2026-12-01",
  updated_at: "2026-12-01",
};

describe.each([
  {
    name: "QuickSwitcher",
    renderDialog: (open: boolean, onOpenChange: (o: boolean) => void) => (
      <QuickSwitcher
        sessions={[]}
        open={open}
        onOpenChange={onOpenChange}
        onSelectSession={vi.fn()}
      />
    ),
    closeVia: "Close" as string | null,
  },
  {
    name: "ShortcutsHelp",
    renderDialog: (open: boolean, onOpenChange: (o: boolean) => void) => (
      <ShortcutsHelp bindings={[]} open={open} onOpenChange={onOpenChange} />
    ),
    closeVia: null, // Escape
  },
  {
    name: "StoaGuide",
    renderDialog: (open: boolean, onOpenChange: (o: boolean) => void) => (
      <StoaGuide open={open} onOpenChange={onOpenChange} />
    ),
    closeVia: null,
  },
  {
    name: "ProjectSettingsDialog",
    renderDialog: (open: boolean, onOpenChange: (o: boolean) => void) => (
      <ProjectSettingsDialog
        project={project}
        open={open}
        onClose={() => onOpenChange(false)}
        onSave={vi.fn()}
      />
    ),
    closeVia: "Cancel",
  },
])("$name opener focus wiring", ({ renderDialog, closeVia }) => {
  it("restores the opener on close", async () => {
    function Wrap() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Dialog opener
          </button>
          {renderDialog(open, setOpen)}
        </>
      );
    }
    render(<Wrap />);
    const opener = screen.getByRole("button", { name: "Dialog opener" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true)
    );

    if (closeVia) {
      const closeBtn = Array.from(
        dialog.querySelectorAll<HTMLButtonElement>("button")
      ).find((b) =>
        closeVia === "Close"
          ? b.getAttribute("data-slot") === "dialog-close"
          : b.textContent?.trim() === closeVia
      );
      expect(closeBtn).toBeTruthy();
      fireEvent.click(closeBtn!);
    } else {
      fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    }

    await waitGone();
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
});
