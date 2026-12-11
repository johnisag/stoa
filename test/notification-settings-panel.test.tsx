// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { NotificationSettings } from "@/components/NotificationSettings";
import { defaultSettings } from "@/lib/notifications";

const vp = vi.hoisted(() => ({ isMobile: false }));

vi.mock("@/hooks/useViewport", () => ({
  useViewport: () => ({
    isMobile: vp.isMobile,
    isDesktop: !vp.isMobile,
    isHydrated: true,
  }),
}));
vi.mock("@/hooks/useWebPush", () => ({
  useWebPush: () => ({
    supported: false,
    subscribed: false,
    busy: false,
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    sendTest: vi.fn(),
  }),
}));

beforeAll(() => {
  // Radix Popper measures its anchor; jsdom has no ResizeObserver.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  vp.isMobile = false;
});

// The panel opens from the Settings & tools menu (no Bell trigger), so the test
// renders a stand-in for that row beside it.
function panel(open: boolean, waiting: { id: string; name: string }[] = []) {
  return (
    <>
      <button type="button" data-settings-trigger>
        Settings &amp; tools
      </button>
      <NotificationSettings
        hideTrigger
        open={open}
        onOpenChange={vi.fn()}
        settings={defaultSettings}
        permissionGranted
        waitingSessions={waiting}
        onUpdateSettings={vi.fn()}
        onRequestPermission={vi.fn(async () => true)}
      />
    </>
  );
}

// Held by query, not by role: an open modal menu aria-hides the rest of the page.
const settingsButton = () =>
  document.querySelector<HTMLElement>("[data-settings-trigger]")!;
const content = () =>
  document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]');
const hiddenTrigger = () =>
  document.querySelector<HTMLElement>('[data-slot="dropdown-menu-trigger"]');

// Radix dispatches the close-focus step from a timer after the menu unmounts.
const afterCloseTimers = () => new Promise((r) => setTimeout(r, 20));

describe("NotificationSettings without a trigger", () => {
  it("desktop: opens bottom-left, aligned to the start", () => {
    render(panel(true));
    expect(content()?.getAttribute("data-align")).toBe("start");
    expect(content()?.getAttribute("data-side")).toBe("top");
    expect(hiddenTrigger()?.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["md:bottom-12", "md:left-2", "md:translate-x-0"])
    );
  });

  it("desktop: closing returns focus to the Settings & tools row", async () => {
    const { rerender } = render(panel(true));
    expect(content()).not.toBeNull();
    expect(document.activeElement).not.toBe(settingsButton());
    rerender(panel(false));
    expect(content()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(settingsButton()));
  });

  it("phone: stays centred and leaves focus alone", async () => {
    vp.isMobile = true;
    const { rerender } = render(panel(true));
    expect(content()?.getAttribute("data-align")).toBe("center");
    rerender(panel(false));
    expect(content()).toBeNull();
    await afterCloseTimers();
    expect(document.activeElement).not.toBe(settingsButton());
  });

  it("the waiting list uses the needs-you colour", () => {
    render(panel(true, [{ id: "s1", name: "one" }]));
    const label = screen.getByText("Waiting for input");
    expect(label.className.split(/\s+/)).toContain("text-status-waiting");
    expect(label.className).not.toContain("yellow-");
    expect(screen.getByRole("menuitem", { name: "one" })).toBeTruthy();
  });
});
