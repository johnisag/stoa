/**
 * The My Stoa → designer handoff slot (WF-060/061): one-shot reads, request
 * replacement, arrival subscription for an already-open designer. Nothing
 * here launches anything — it's a pure in-memory slot.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  clearPendingDesignerRequest,
  setPendingDesignerRequest,
  subscribePendingDesignerRequest,
  takePendingDesignerRequest,
} from "@/lib/workflow-designer-intake";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";

const doc: BuilderDoc = {
  name: "Proposed",
  workingDirectory: "/repo",
  nodes: [],
  notes: [],
};

beforeEach(() => clearPendingDesignerRequest());
afterEach(() => clearPendingDesignerRequest());

describe("pending designer intake", () => {
  it("returns null when nothing is pending", () => {
    expect(takePendingDesignerRequest()).toBeNull();
  });

  it("hands back the request exactly once (one-shot read)", () => {
    const request = { kind: "blank" as const };
    setPendingDesignerRequest(request);
    expect(takePendingDesignerRequest()).toEqual(request);
    expect(takePendingDesignerRequest()).toBeNull();
  });

  it("carries each request shape", () => {
    setPendingDesignerRequest({
      kind: "specs",
      projectId: "p1",
      source: { kind: "file", path: "C:\\repo\\specs.md" },
    });
    expect(takePendingDesignerRequest()).toEqual({
      kind: "specs",
      projectId: "p1",
      source: { kind: "file", path: "C:\\repo\\specs.md" },
    });

    setPendingDesignerRequest({
      kind: "document",
      doc,
      savedWorkflowId: "wf-1",
      changeSummary: "adds a review gate",
    });
    expect(takePendingDesignerRequest()).toEqual({
      kind: "document",
      doc,
      savedWorkflowId: "wf-1",
      changeSummary: "adds a review gate",
    });
  });

  it("a newer request replaces an unconsumed one", () => {
    setPendingDesignerRequest({ kind: "blank" });
    setPendingDesignerRequest({ kind: "document", doc, savedWorkflowId: null });
    expect(takePendingDesignerRequest()).toEqual({
      kind: "document",
      doc,
      savedWorkflowId: null,
    });
  });

  it("notifies a subscribed (already-open) designer, which takes the request", () => {
    const notify = vi.fn();
    const unsubscribe = subscribePendingDesignerRequest(notify);
    setPendingDesignerRequest({ kind: "blank" });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(takePendingDesignerRequest()).toEqual({ kind: "blank" });
    unsubscribe();
    setPendingDesignerRequest({ kind: "blank" });
    expect(notify).toHaveBeenCalledTimes(1); // unsubscribed → no more calls
  });
});
