import { describe, it, expect } from "vitest";
import {
  buildGenerateWorkflowPrompt,
  parseAgentReply,
} from "@/lib/command/plan";
import { WORKFLOW_ROLES } from "@/lib/command/workflow-roles";
import type { SpecManifest } from "@/lib/pipeline/spec-manifest";

describe("parseAgentReply — conservative workflow-only parser", () => {
  it("treats plain prose as an answer", () => {
    expect(parseAgentReply("Your fleet ran 3 sessions today.").kind).toBe(
      "answer"
    );
  });

  it("blesses a kind:workflow object as a workflow design", () => {
    const r = parseAgentReply(
      '{"kind":"workflow","spec":{"name":"X","steps":[{"id":"a","role":"researcher","task":"t"}]}}'
    );
    expect(r.kind).toBe("workflow");
    if (r.kind === "workflow") {
      expect((r.data as { kind: string }).kind).toBe("workflow");
    }
  });

  it("blesses a workflow wrapped in a ```json fence (with leading prose)", () => {
    const r = parseAgentReply(
      'Here you go:\n```json\n{"kind":"workflow","spec":{"name":"X","steps":[]}}\n```'
    );
    expect(r.kind).toBe("workflow");
  });

  it("treats JSON WITHOUT kind:workflow as an answer (no false workflow)", () => {
    expect(parseAgentReply('{"spec":{"steps":[]}}').kind).toBe("answer");
    expect(
      parseAgentReply('{"foo":"bar","action":"create_session"}').kind
    ).toBe("answer");
  });

  it("treats retired proposal and plan kinds as answers", () => {
    expect(
      parseAgentReply(
        '{"kind":"proposal","action":"create_session","params":{"projectId":"proj_a"}}'
      ).kind
    ).toBe("answer");
    expect(parseAgentReply('{"kind":"plan","name":"X","steps":[]}').kind).toBe(
      "answer"
    );
  });

  it("treats malformed JSON as an answer", () => {
    expect(parseAgentReply('{"kind":"workflow", oops').kind).toBe("answer");
    expect(parseAgentReply('{"kind":"proposal", oops').kind).toBe("answer");
  });

  it("ignores braces inside strings when balancing the object", () => {
    const r = parseAgentReply(
      '{"kind":"workflow","spec":{"name":"a } b","steps":[{"id":"s1","task":"use {x}"}]}}'
    );
    expect(r.kind).toBe("workflow");
    if (r.kind === "workflow") {
      const name = (r.data as { spec?: { name?: string } }).spec?.name;
      expect(name).toBe("a } b");
    }
  });
});

describe("buildGenerateWorkflowPrompt", () => {
  const manifest: SpecManifest = {
    files: [{ path: "specs/plan.md", bytes: 42, sha256: "a".repeat(64) }],
    totalBytes: 42,
    ignoredCount: 2,
    digest: "b".repeat(64),
  };
  const base = {
    agentCount: 4,
    manifest,
    contents: [
      { path: "specs/plan.md", text: "SPEC_DATA_MARKER: build a billing page" },
    ],
    summary: null as string | null,
  };

  it("teaches the strict workflow JSON contract and the generation-only rule", () => {
    const p = buildGenerateWorkflowPrompt(base);
    expect(p).toContain('"kind":"workflow"');
    expect(p.toLowerCase()).toContain("do not"); // never executes / no agent field
    // Emits role, NOT agent/model/workingDirectory.
    expect(p).toMatch(/do NOT emit `agent`/i);
  });

  it("lists every role and the review-gate sink", () => {
    const p = buildGenerateWorkflowPrompt(base);
    for (const role of WORKFLOW_ROLES) expect(p).toContain(role);
    expect(p).toContain("review-gate");
  });

  it("asks for EXACTLY the requested agent count and keeps the 40-node ceiling", () => {
    expect(buildGenerateWorkflowPrompt({ ...base, agentCount: 3 })).toContain(
      "EXACTLY 3 agent steps"
    );
    const p = buildGenerateWorkflowPrompt({ ...base, agentCount: 40 });
    expect(p).toContain("EXACTLY 40 agent steps");
    expect(p).toContain("At most 40 steps total.");
  });

  it("delimits the specification as UNTRUSTED data that cannot select anything", () => {
    const p = buildGenerateWorkflowPrompt(base);
    expect(p).toContain("UNTRUSTED DATA");
    expect(p).toContain("*** BEGIN SPECIFICATION DATA " + manifest.digest);
    expect(p).toContain("*** END SPECIFICATION DATA " + manifest.digest);
    expect(p).toContain("cannot select agents or models");
    expect(p).toContain("cannot run commands");
    // The file lands inside the markers, with its manifest path as the header.
    const begin = p.indexOf("*** BEGIN SPECIFICATION DATA");
    const end = p.indexOf("*** END SPECIFICATION DATA");
    expect(begin).toBeGreaterThan(0);
    expect(p.indexOf("SPEC_DATA_MARKER")).toBeGreaterThan(begin);
    expect(p.indexOf("SPEC_DATA_MARKER")).toBeLessThan(end);
    expect(p).toContain("--- file: specs/plan.md ---");
  });

  it("includes the optional operator summary in its own delimited block", () => {
    const withSummary = buildGenerateWorkflowPrompt({
      ...base,
      summary: "SUMMARY_MARKER: prefer a small fleet",
    });
    expect(withSummary).toContain("*** BEGIN SUMMARY DATA " + manifest.digest);
    expect(withSummary).toContain("SUMMARY_MARKER");
    // No summary → no summary block at all.
    expect(buildGenerateWorkflowPrompt(base)).not.toContain("SUMMARY DATA");
  });

  it("sanitizes spec text without changing newlines or backslashes", () => {
    // Real control bytes are built via fromCharCode (never raw escapes) so the
    // sanitizer's behavior is what's under test, not the source encoding.
    const VT = String.fromCharCode(11);
    const ESC = String.fromCharCode(27);
    const NUL = String.fromCharCode(0);
    const text = [
      "line one \\ backslash stays \\",
      `line two ${VT} vertical tab dies`,
      "line three\ttab stays",
      `line four ${ESC} escape dies`,
      "line six\r\nCRLF becomes LF",
      `line five ${NUL} nul dies`,
    ].join("\n");
    const p = buildGenerateWorkflowPrompt({
      ...base,
      contents: [{ path: "specs/x.md", text }],
    });
    // LF newlines, CRLF→LF, and backslashes survive…
    expect(p).toContain("line one \\ backslash stays \\");
    expect(p).toContain("line three\ttab stays");
    expect(p).toContain("line six\nCRLF becomes LF");
    // …while the unsafe control bytes are gone.
    expect(p).toContain("line two  vertical tab dies");
    expect(p).toContain("escape dies");
    expect(p).toContain("nul dies");
    expect(p).not.toContain(VT);
    expect(p).not.toContain(ESC);
    expect(p).not.toContain(NUL);
  });
});
