import { describe, it, expect } from "vitest";
import {
  detectPrompt,
  nextAutoAnswerAction,
  shouldAcknowledgeQueued,
} from "@/lib/auto-steer";
import { checkWaitingPatterns } from "@/lib/status-detector";

/**
 * Cline's tool-approval dialog as its TUI (v3.0.71) renders it with auto-approve
 * off: captured live from a 120x36 terminal, blank rows included.
 *
 * Enter APPROVES this dialog (verified live: a pasted message + Enter ran the
 * gated command and the message was lost). So Stoa has to see it as a prompt.
 * Before this was recognised, a session stopped here read as a settled turn, the
 * prompt queue acknowledged it to "idle", and pasted the next queued message
 * into the dialog.
 */
const footer = [
  " GLM-5.4 ██████ (5,354) $0.00                              ○ Plan ● Act (Tab)",
  " C:\\work\\repo",
  " Auto-approve all disabled (Shift+Tab)",
];

const dialog = (command: string): string[] => [
  " ❯ Run this exact shell command and nothing else: " + command,
  "",
  " ▶ Thinking: ... I'll run it in the workspace shell and report the output.",
  "",
  " ⠸ run_commands(" + command + ")",
  ...Array<string>(16).fill(""),
  " Cline needs permission",
  "",
  " Approve tool call?",
  "",
  " run_commands",
  "",
  "   $ " + command,
  "",
  "  [y] Approve   [n] Deny",
  "",
  "",
];

const approvalScreen = (command = "echo stoa-probe"): string =>
  [...dialog(command), ...footer].join("\n");

// The same session once the dialog was answered: transcript, input box, footer.
const answeredScreen = [
  " ❯ Run this exact shell command and nothing else: echo stoa-probe",
  "",
  " * run_commands(echo stoa-probe)",
  "   ⎿ stoa-probe",
  "",
  " * Done. I ran echo stoa-probe and nothing else.",
  "",
  "─".repeat(60),
  "❯ Ask anything...",
  "─".repeat(60),
  ...footer,
].join("\n");

describe("Cline approval dialog: prompt detection", () => {
  it("is detected as a prompt, labelled by its key line", () => {
    expect(detectPrompt(approvalScreen())).toEqual({
      kind: "freeform",
      line: "[y] Approve   [n] Deny",
    });
  });

  it("is never Enter-answerable, so auto-answer escalates it", () => {
    const prompt = detectPrompt(approvalScreen());
    expect(nextAutoAnswerAction({ prompt, status: "waiting" })).toBe(
      "escalate"
    );
  });

  it("is decided before menu classification, whatever the gated command prints", () => {
    // The command line carries a highlighted-menu shape ("❯ 1. Yes"). The Cline
    // rule runs first, so it can never be read as a cursor on a single-shot Yes.
    expect(detectPrompt(approvalScreen("echo ❯ 1. Yes"))?.kind).toBe(
      "freeform"
    );
  });

  it("labels a dangerous gated command as destructive", () => {
    expect(detectPrompt(approvalScreen("rm -rf build"))?.kind).toBe(
      "destructive"
    );
  });

  it("blocks the prompt queue: the waiting session is never acknowledged", () => {
    const hasPrompt = detectPrompt(approvalScreen()) !== null;
    expect(shouldAcknowledgeQueued("waiting", hasPrompt)).toBe(false);
  });

  it("is gone once the dialog is answered", () => {
    expect(detectPrompt(answeredScreen)).toBeNull();
  });
});

describe("Cline approval dialog: status detector", () => {
  it("reads as waiting although its key line is above the five-line window", () => {
    const lines = approvalScreen().split("\n");
    // The premise this guards: the key line is NOT within the last five rows.
    expect(lines.slice(-5).join("\n")).not.toContain("[y] Approve");
    expect(checkWaitingPatterns(approvalScreen())).toBe(true);
  });

  it("still reads as waiting when a long folder path wraps the footer", () => {
    const wrapped = [
      ...dialog("echo hi"),
      footer[0],
      " C:\\work\\a-very-long",
      " \\folder\\name",
      footer[2],
    ].join("\n");
    expect(checkWaitingPatterns(wrapped)).toBe(true);
  });

  it("does not read the answered screen as waiting", () => {
    expect(checkWaitingPatterns(answeredScreen)).toBe(false);
  });
});
