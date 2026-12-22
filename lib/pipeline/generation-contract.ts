/**
 * "Generate from specifications" — the wire contract shared by the generation
 * route, its service, the assistant's generate action and the designer UI.
 * Pure types and tiny helpers only: no node builtins, so client hooks can
 * import it.
 */
import type { BuilderDoc } from "./builder-model";
import type {
  WorkflowExecutionDefaults,
  WorkflowFieldError,
} from "./run-contract";
import type {
  SpecImportErrorCode,
  SpecManifest,
  SpecSourceChoice,
} from "./spec-manifest";

/** One harness/model pair. A null model keeps the harness's own default. */
export interface ExecutionProfile {
  agent: string;
  model: string | null;
}

export const SAME_FOR_ALL_DEFAULT = true;

/** The optional summary complements the specification text; it is never required. */
export const GENERATION_SUMMARY_MAX_CHARS = 4_000;

/** Client-minted ids (draft, generation): UUID-safe tokens only. */
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function isClientId(value: unknown): value is string {
  return typeof value === "string" && CLIENT_ID_PATTERN.test(value);
}

export interface GenerateWorkflowRequest {
  /** The canvas this generation belongs to: one active generation per draft. */
  draftId: string;
  /** This attempt. Every explicit regeneration mints a new one. */
  generationId: string;
  projectId: string;
  source: SpecSourceChoice;
  summary: string | null;
  agentCount: number;
  sameProfileForAll: boolean;
  conductor: ExecutionProfile;
  worker: ExecutionProfile;
}

/** A generation result carries a draft and its lineage — never a run id. */
export interface GenerateWorkflowResponse {
  doc: BuilderDoc;
  /** Normalized trusted defaults, saved with the definition. */
  executionDefaults: WorkflowExecutionDefaults;
  manifest: SpecManifest;
  generationId: string;
  /** Non-blocking notes, e.g. ignored unsupported source files. */
  warnings: string[];
}

export const GENERATION_ERROR_CODES = [
  "INVALID_REQUEST",
  "GENERATION_IN_FLIGHT",
  "GENERATION_CANCELED",
  "GENERATION_FAILED",
  "INVALID_GENERATION_OUTPUT",
] as const;
export type GenerationErrorCode = (typeof GENERATION_ERROR_CODES)[number];

/** Error body of POST /api/command/generate-workflow. A rejected source carries
 * its own SpecImportErrorCode instead of a generation code. */
export interface GenerateWorkflowError {
  error: string;
  code: GenerationErrorCode | SpecImportErrorCode;
  /** Project-relative display path of the file a source error is about. */
  path?: string | null;
  /** Bounded per-node reasons behind INVALID_GENERATION_OUTPUT. */
  fields?: WorkflowFieldError[];
  /** The attempt that holds the draft, behind GENERATION_IN_FLIGHT. */
  activeGenerationId?: string;
}
