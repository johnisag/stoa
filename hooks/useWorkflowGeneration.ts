"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  GenerateWorkflowRequest,
  GenerateWorkflowResponse,
} from "@/lib/pipeline/generation-contract";
import {
  generateWorkflow,
  GenerationApiError,
} from "@/data/workflows/generation";

/** WF-021: idle → validating → generating → draft_ready, terminal failed/canceled. */
export type GenerationPhase =
  "idle" | "validating" | "generating" | "draft_ready" | "failed" | "canceled";

export interface GenerationFailure {
  message: string;
  code: string | null;
  /** Project-relative display path a source error is about (or null). */
  path: string | null;
}

export type GenerationInput = Omit<
  GenerateWorkflowRequest,
  "draftId" | "generationId"
>;

/** A finished attempt, ready to apply to the canvas. Never carries a run id. */
export type GenerationResult = GenerateWorkflowResponse;

/** A UUID-safe client id (isClientId shape) minted fresh per attempt. */
export function newClientId(prefix: string): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 10)}`;
}

export interface WorkflowGeneration {
  phase: GenerationPhase;
  /** The latest attempt's generation id (null before the first). */
  generationId: string | null;
  /** The draft_ready result — the form applies it to the canvas. */
  result: GenerationResult | null;
  /** Why the attempt failed (source, conductor output, stale canvas). */
  failure: GenerationFailure | null;
  /** True while a request is active: Generate is disabled, Cancel is live. */
  active: boolean;
  /** Start a NEW explicit attempt. No-op while one is already active. */
  start: (input: GenerationInput) => void;
  /** Abort the active fetch; the previous canvas draft is kept untouched. */
  cancel: () => void;
  /** Back to idle after a result was applied (or dismissed). */
  reset: () => void;
}

/**
 * The generation state machine behind "Generate from specs" (WF-021/022/027/028).
 *
 * - `validating` runs the injected pre-flight (the form re-checks its source
   manifest right before launch) and `generating` is the conductor request.
 * - One active request per canvas draft: `start` is a no-op while one runs, so
 *   duplicate Generate clicks can't double-launch a conductor.
 * - The machine never touches the canvas — the FORM applies a `draft_ready`
 *   result — so a failure, a cancellation, or a declined apply always leaves
 *   the previous draft alone.
 * - A response is accepted only when its attempt is still current AND the
 *   canvas fingerprint (source + revision, supplied by the builder) is
 *   unchanged since the request was made (WF-028); a stale response is dropped
 *   as a failure and never overwrites the newer canvas.
 */
export function useWorkflowGeneration(opts: {
  /** The canvas this generation belongs to — one active generation per draft. */
  draftId: string;
  /** Canvas source+revision snapshot, read at start and again at response time. */
  getFingerprint: () => string;
  /** Pre-flight before the conductor launches (throws → failed). */
  validate?: () => Promise<void>;
}): WorkflowGeneration {
  const { draftId, getFingerprint, validate } = opts;
  const [phase, setPhase] = useState<GenerationPhase>("idle");
  const [generationId, setGenerationId] = useState<string | null>(null);
  const [result, setResult] = useState<GenerationResult | null>(null);
  const [failure, setFailure] = useState<GenerationFailure | null>(null);
  // The current attempt's ids + canvas fingerprint at request time. A ref, so
  // the fetch completion compares live values without waiting for a render.
  const attempt = useRef<{
    draftId: string;
    generationId: string;
    fingerprint: string;
  } | null>(null);
  const controller = useRef<AbortController | null>(null);

  // A generation still running when the form unmounts must not set state or
  // outlive it: abort, and let the guards below swallow the late settlement.
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
      controller.current?.abort();
    },
    []
  );

  const start = useCallback(
    (input: GenerationInput) => {
      if (phase === "validating" || phase === "generating") return;
      const id = newClientId("gen");
      attempt.current = {
        draftId,
        generationId: id,
        fingerprint: getFingerprint(),
      };
      setGenerationId(id);
      setResult(null);
      setFailure(null);
      setPhase("validating");
      const ac = new AbortController();
      controller.current = ac;

      const run = async () => {
        // Pre-flight validation (the source is still importable).
        if (validate) {
          try {
            await validate();
          } catch (e) {
            if (!alive.current || controller.current !== ac) return;
            setFailure({
              message:
                e instanceof Error
                  ? e.message
                  : "The specification source could not be validated",
              code: null,
              path: null,
            });
            setPhase("failed");
            return;
          }
        } else {
          // No pre-flight: still yield once so "validating" paints a frame.
          await Promise.resolve();
        }
        if (!alive.current || controller.current !== ac) return;
        setPhase("generating"); // the conductor launch (WF-020: Generate only)
        try {
          const response = await generateWorkflow(
            { ...input, draftId, generationId: id },
            ac.signal
          );
          if (!alive.current || controller.current !== ac) return;
          // WF-028: apply only when the attempt is current and the canvas
          // source and revision are unchanged since the request was made.
          const current = attempt.current;
          const stale =
            !current ||
            current.generationId !== id ||
            current.draftId !== draftId ||
            getFingerprint() !== current.fingerprint;
          if (stale) {
            setFailure({
              message:
                "The canvas changed while generating, so this draft was discarded. Generate again to redo it.",
              code: null,
              path: null,
            });
            setPhase("failed");
            return;
          }
          setResult(response);
          setPhase("draft_ready");
        } catch (e) {
          if (!alive.current || controller.current !== ac) return;
          if (e instanceof DOMException && e.name === "AbortError") {
            setPhase("canceled");
            return;
          }
          const api = e instanceof GenerationApiError ? e : null;
          const err =
            e instanceof Error
              ? e
              : new Error("Failed to generate the workflow");
          setFailure({
            message: err.message,
            code: api?.code ?? null,
            path: api?.path ?? null,
          });
          setPhase("failed");
        }
      };
      void run();
    },
    [phase, draftId, getFingerprint, validate]
  );

  const cancel = useCallback(() => {
    if (phase !== "validating" && phase !== "generating") return;
    // Abort the exact request; its rejection settles the phase to "canceled".
    controller.current?.abort();
  }, [phase]);

  const reset = useCallback(() => {
    if (phase === "validating" || phase === "generating") return;
    attempt.current = null;
    setGenerationId(null);
    setResult(null);
    setFailure(null);
    setPhase("idle");
  }, [phase]);

  return {
    phase,
    generationId,
    result,
    failure,
    active: phase === "validating" || phase === "generating",
    start,
    cancel,
    reset,
  };
}
