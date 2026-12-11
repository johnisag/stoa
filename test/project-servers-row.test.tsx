// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ProjectServersRow } from "@/components/DevServers/ProjectServersRow";
import type { DevServerStatus } from "@/lib/db";

afterEach(cleanup);

const servers = (...statuses: DevServerStatus[]) =>
  statuses.map((status) => ({ status }));

function renderRow(list: { status: DevServerStatus }[]) {
  return render(
    <ProjectServersRow servers={list}>
      <div data-testid="cards" />
    </ProjectServersRow>
  );
}

describe("ProjectServersRow", () => {
  it("renders nothing without servers", () => {
    const { container } = renderRow([]);
    expect(container.innerHTML).toBe("");
  });

  it("is one collapsed row", () => {
    renderRow(servers("stopped", "starting", "stopped"));
    const row = screen.getByRole("button", { name: "Servers (3)" });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("cards")).toBeNull();
  });

  it("expands in place and collapses again", () => {
    renderRow(servers("stopped", "stopped"));
    const row = screen.getByRole("button", { name: "Servers (2)" });
    fireEvent.click(row);
    expect(screen.getByTestId("cards")).toBeTruthy();
    expect(row.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(row);
    expect(screen.queryByTestId("cards")).toBeNull();
    expect(row.getAttribute("aria-expanded")).toBe("false");
  });

  it("red dot when a server failed", () => {
    const { container } = renderRow(servers("running", "failed", "running"));
    expect(container.querySelector(".bg-status-error")).not.toBeNull();
    expect(container.querySelector(".bg-status-running")).toBeNull();
    // The dot is decorative; the words carry the state.
    expect(
      screen.getByRole("button", { name: "Servers (3), a server failed" })
    ).toBeTruthy();
  });

  it("green dot when one runs and none failed", () => {
    const { container } = renderRow(servers("stopped", "running"));
    expect(container.querySelector(".bg-status-running")).not.toBeNull();
    expect(container.querySelector(".bg-status-error")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Servers (2), running" })
    ).toBeTruthy();
  });

  it("no dot when all are stopped or starting", () => {
    const { container } = renderRow(servers("stopped", "starting"));
    expect(container.querySelector(".bg-status-running")).toBeNull();
    expect(container.querySelector(".bg-status-error")).toBeNull();
  });

  it("one fixed height", () => {
    renderRow(servers("running"));
    const row = screen.getByRole("button", { name: /^Servers \(1\)/ });
    expect(row.classList.contains("h-11")).toBe(true);
    expect(row.classList.contains("md:h-8")).toBe(true);
  });
});
