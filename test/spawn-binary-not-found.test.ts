/**
 * A missing agent CLI must fail with an ACTIONABLE error, not node-pty's
 * nameless "File not found: " (which the attach path used to flatten into the
 * generic "Failed to attach session"). The user needs the binary named and the
 * remediation spelled out.
 */
import { describe, expect, it } from "vitest";
import { spawnSession } from "@/lib/session-backend/pty/registry";

const MISSING = "stoa-definitely-not-a-real-cli-9f3a7c";

describe("spawnSession with a missing agent CLI", () => {
  it("names the binary and the remediation instead of a bare file-not-found", () => {
    expect(() =>
      spawnSession("test-missing-cli", {
        binary: MISSING,
        args: ["--version"],
        cwd: process.cwd(),
      })
    ).toThrow(new RegExp(`Agent CLI "${MISSING}" was not found`));
  });

  it("mentions install/PATH so the message is actionable standalone", () => {
    expect(() =>
      spawnSession("test-missing-cli-2", {
        binary: MISSING,
        args: [],
        cwd: process.cwd(),
      })
    ).toThrow(/install it or add it to PATH/);
  });
});
