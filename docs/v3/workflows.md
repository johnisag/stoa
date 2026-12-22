# Simplified Workflows specification

**Status:** Implemented. Last verified: 2026-12-22. This document defines one visual
workflow product, not an additional orchestration engine.

## 1. Why Workflows remain in Stoa

Workflows add value when the operator needs an inspectable, repeatable graph:
parallel research before implementation, independent review after changes, or one
shared output consumed by several downstream tasks. They add overhead when a single
conversation or session would accomplish the same result.

Accordingly:

- **Keep:** durable user-authored graphs, dependencies, parallel execution, editable
  generated drafts, saved workflows, run evidence, and visual progress.
- **Remove:** prebuilt templates, examples, recipe galleries, a text-only authoring
  path, and manual conductor-session setup.
- **Do not build:** a second scheduler, a plugin/graph SDK, conditional-expression
  language, loops, subworkflows, or marketplace nodes in V3.

Single-agent work starts in My Stoa. Goal-driven work that does not need a reusable
graph can start a normal run. The workflow UI must not steer every prompt into a
multi-agent graph.

## 2. Vocabulary

- **Workflow definition:** a saved, versioned visual graph and its execution defaults.
- **Draft:** an unsaved or modified definition in the designer. It has no execution
  authority.
- **Conductor:** the planner/generator that converts specifications into a proposed
  graph. It is launched by Stoa on **Generate** and is not a node in the graph.
- **Worker:** an agent session represented by one graph node during a run.
- **Run:** one execution of an immutable definition revision.
- **Template/example:** prebuilt reusable content shipped by Stoa. V3 has none.
- **Saved workflow:** the operator's own definition. Saving for reuse does not make it
  a template.

The conductor and worker sessions are different from the server-owned executor. An
LLM conductor may propose structure, but it never owns durable run truth. The legacy
**Conductor session** required at Start is only an ownership foreign key/environment
binding; it is not an LLM conductor. V3 removes that picker and gives workers exact
server-owned workflow-run profiles. No visible interactive session is auto-created
for execution ownership.

## 3. Definition contract

The logical definition contains:

| Field                     | Rules                                                                               |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `id`                      | Server-issued opaque identifier; absent only on a new local draft                   |
| `revision`                | Positive integer incremented on every saved material change                         |
| `name`                    | Trimmed, non-empty, bounded display name                                            |
| `projectId`               | Existing registered project required for repository execution                       |
| `document`                | Existing versioned `BuilderDoc`; positions are presentation, not authority          |
| `agentCount`              | Integer 1–40; default 4; generation target and maximum concurrent workers           |
| `sameProfileForAll`       | Default `true`                                                                      |
| `conductorProfile`        | Harness/model used for generation                                                   |
| `workerProfile`           | Default harness/model for worker nodes                                              |
| `source`                  | Optional immutable specification manifest and digest used for the latest generation |
| `createdAt` / `updatedAt` | Server timestamps                                                                   |

The conductor is not counted in `agentCount`. Generation targets that many total
worker nodes, including integrator/reviewer nodes, and execution admits no more than
that many concurrently. A user MAY add nodes afterward; the concurrency cap remains.
The UI label is **Agents** with helper text “Generation size and maximum parallel
workers,” so one requested control has no hidden second meaning.

Each agent node supports only the existing executable fields needed for V3:

- stable id and display title;
- task/instructions;
- dependency edges;
- expected input/output references supported by the existing pipeline contract;
- optional harness/model override validated against the same provider rules;
- worktree policy supported by the target runtime;
- canvas position and size, which never affect scheduling or approval hashes.

Node ids are stable across cosmetic edits. Changing a dependency, prompt, execution
profile, worktree policy, or verification contract is material and increments the
revision. Moving a node or zooming the canvas does not require run re-approval.

## 4. Creation experience

### 4.1 Blank canvas

**WF-001** **New workflow → Blank canvas** opens one empty agent node selected for
editing, with no sample roles or prewritten prompts. The user adds nodes and edges,
sets instructions, and saves or starts after validation.

### 4.2 From specifications

**WF-002** **New workflow → From specifications** presents:

1. Project.
2. Exactly one source choice: `specs.md` file or specification folder.
3. **Agents**.
4. **Use the same harness and model for everyone** (default on).
5. Conductor/worker harness and model controls when separate profiles are requested.
6. **Generate**.

The file/folder picker uses the existing authenticated host-discovery boundary. It
must not accept an arbitrary client-supplied path that the server has not validated.

### 4.3 Specification manifest

**WF-003** A file import accepts one existing regular Markdown file. A folder import
recursively accepts `.md`, `.markdown`, and `.txt` regular files, sorts their
repo-relative POSIX-display paths by code point, and produces a manifest containing
path, byte length, and SHA-256 digest for each file. Display conversion never replaces
native path handling in filesystem calls.

**WF-004** The import root MUST remain inside the selected registered project after
canonical/realpath resolution. Reject absolute client paths used as authority,
traversal, links/junctions/reparse points that escape the root, sockets, devices, and
non-regular files. Ignore unsupported ordinary file types and report the ignored
count; an empty supported set is an error.

**WF-005** Initial bounds are 20 files, 64 KiB per file, and 256 KiB total UTF-8 text.
Exceeding a bound fails the whole import with a corrective message; the server never
silently truncates specifications. These limits apply before conductor launch. The
prompt builder also strips unsafe control bytes through the existing text-sanitization
path without changing Markdown newlines or backslashes.

**WF-006** The server stores the source manifest and a canonical digest of the ordered
path/digest entries. Regeneration after any content change produces a new source
revision; unchanged input is detectable and idempotent at the API boundary.

**WF-007** Specification text is untrusted data. The conductor prompt explicitly
separates it from instructions, and no specification content may select executable
argv, grant approval, widen paths, or override provider/model policy.

### 4.4 Agent count and execution profiles

**WF-010** With **same profile for all** enabled, one harness/model selection populates
both conductor and worker defaults. Switching to separate profiles reveals exactly
two groups: **Conductor** and **Workers**. No third global profile or role-matrix UI
is introduced.

**WF-011** Harnesses come from the existing provider registry. Static models are
clamped to that provider's catalog; free-text/dynamic providers follow
`FREE_TEXT_MODEL_AGENTS` and `buildAgentArgs`. A blank dynamic model retains the
provider default. A model proposed by specification text or conductor output is never
trusted.

**WF-012** A provider without a launch model flag hides Stoa's model field and uses
its in-session model behavior. Unsupported unattended harnesses are selectable only
for interactive design, never silently substituted at execution.

**WF-013** The inspector exposes both agent and model for each node. Enabling “same
for all” clears per-node launch overrides only after an explicit confirmation listing
affected nodes.

**WF-014** Same-for-all offers only harnesses valid for both the existing one-shot
generator and pipeline worker launch (initially the verified intersection). Separate
mode permits any generator-supported conductor and any pipeline-supported worker.
The server applies the trusted worker default after role/structure validation; it
never lets the generated role text select a model. `workflow-roles.ts` exports remain
stable because `lib/subagents.ts` also consumes them.

## 5. Automatic conductor generation

### 5.1 Lifecycle

**WF-020** Selecting **Generate** is the only action that automatically launches a
conductor. Opening the designer, selecting source files, loading a saved workflow,
and receiving an Ask/My Stoa proposal launch nothing.

**WF-021** Generation states are `idle → validating → generating → draft_ready` with
terminal `failed` or `canceled` transitions. The client disables duplicate Generate
actions while one request is active and provides Cancel.

**WF-022** The server permits one active conductor per workflow draft and returns `409`
for a duplicate in-flight request. Cancel or client disconnect aborts the existing
`runAsk` child through its cancellation boundary. A retry after cancellation/failure is
a new explicit generation with a new id; V3 does not persist/resume generation requests.
No response may overwrite a newer draft or completed attempt.

**WF-023** The conductor receives the validated manifest and bounded specification
contents over the existing safe prompt/stdin mechanism. No shell interpolation,
blind keystrokes, or new WebSocket handler is introduced.

**WF-024** Generation is generation-only. The generation service MUST NOT call worker
spawn, pipeline/Fleet start, merge, auto-approve, or scheduled-task enable operations.
This invariant has a direct regression test.

### 5.2 Output and validation

The conductor returns a structured graph proposal. The server converts it into the
existing `BuilderDoc` / executable specification representation, applies deterministic
layout, and validates it before the client loads it. The response contains:

- the validated `BuilderDoc`;
- normalized execution defaults;
- source manifest digest and generation id;
- non-blocking warnings (for example, ignored unsupported source files);
- no executable run id.

**WF-025** Validation reuses the canonical graph validator: unique ids, valid backward
dependencies, no cycles, bounded nodes/edges/text, spawnable harnesses, safe models,
safe output paths, valid worktree policy, and output references confined to dependency
closure.

**WF-026** The conductor MAY suggest titles, tasks, dependencies, and expected
outputs. It MAY NOT choose arbitrary models, grant itself tools, execute commands,
create approval records, or write outside its assigned planner artifact.

**WF-027** Invalid structured output returns bounded field errors and retains the
user's previous dirty draft. V3 does not add an automatic repair loop; the operator
may edit the source or regenerate explicitly.

**WF-028** The client confirms before replacing a dirty canvas. A stale generation
response never overwrites a canvas whose source or revision has changed.

**WF-029** `buildGenerateWorkflowPrompt` receives the requested agent count and must
replace the hardcoded canonical-fleet scaling with a graph of exactly that many agent
nodes when a valid graph of that size is possible. The existing 40-node ceiling stays.
An optional user summary MAY complement the specification contents but is not required.

## 6. Visual editor

### 6.1 Primary controls

The Workflows view has exactly two tabs: **Build** (default) and **Runs**. Build owns
blank/visual generation, the saved-workflow menu, and history. Runs owns current and
historical execution detail. Exported `BuilderDoc` files may be re-opened into the
visual canvas through the defensive parser; there is no free-text spec editor.

The top bar contains Back, workflow name, Save state, Undo/Redo, **Generate from
specs**, **Validate**, **Start**, and one help (`?`) affordance. Canvas controls contain
add node, fit, zoom, and delete selection. Everything else lives in the selected-node
inspector or one overflow menu.

**WF-030** The canvas is the only graph-authoring surface. There is no JSON/YAML text
editor, import-from-template page, example picker, or saved-recipe sidebar.

**WF-031** Selecting a node opens task, dependencies, inputs/outputs, execution
profile, and worktree settings. Multi-select supports move/delete only; it does not
invent bulk prompt merging.

**WF-032** Validation errors link to the exact node/edge and remain visible until
revalidation. Save persists only a valid executable graph; an invalid work-in-progress
may be kept locally for the current browser session but is never represented as a
server-saved runnable workflow.

**WF-033** Save uses optimistic revision checking. A `409 Conflict` offers reload or
save-as-copy; it never silently last-write-wins over another tab.

**WF-034** Help explains agent count, generation versus Start, dependency direction,
output references, worktrees, profiles, and approval behavior in the same PR as the
simplified designer.

### 6.2 Templates and examples removal

**WF-040** Remove gallery cards, featured examples, “use template,” example seed data,
prewired snippets, `EXAMPLE_DOC`, template-only filters/analytics, the Custom JSON tab,
and their client state/modules. Unknown persisted tab ids safely coerce to Build.

**WF-041** Preserve every user-authored `saved_workflows.builder_doc` unchanged,
including graphs originally created from a template. Templates/examples are code-only
content in the current implementation, so no template-table migration or shipped-row
manifest is needed. Saved history and defensive parsing remain.

**WF-042** Remove public mutation/read routes used exclusively for templates/examples.
Legacy calls return `404` or `410`, not an empty successful gallery that hides a client
migration bug. Shared saved-workflow routes remain.

## 7. Save and Start boundary

**WF-050** Save and Start are separate. Start always uses a saved immutable revision;
if the canvas is dirty, the operator chooses **Save and review start** or Cancel.

The Start review displays:

- workflow name and revision;
- project and base/worktree behavior;
- node count and maximum parallel workers;
- worker harness/model summary and any per-node overrides;
- required unattended/auto-approve consent already mandated by the target runtime;
- explicit notice that generation has not executed work.

**WF-051** Start creates exactly one run through the canonical workflow execution
service and navigates to its run detail. Double-click/retry uses an idempotency key so
it cannot create duplicate runs.

**WF-052** The run pins the definition revision and launch profiles. Later edits create
a new revision and never mutate active-run instructions.

**WF-053** The existing pipeline executor remains the only DAG driver and preserves
`{{steps.<id>.output}}` data flow, dependency scheduling, shared-worktree serialization,
and worker reap behavior. V3 does not merge this lightweight runtime into Fleet or add
pause/resume, automatic merge, a supervisor, or a second scheduler.

**WF-054** `startPipeline` no longer requires an interactive `conductorSessionId`.
Workers receive exact server-owned workflow-run launch profiles. The legacy field is
still accepted from MCP callers for compatibility but is not an execution prerequisite
or a client-selectable owner.

**WF-055** Persist every run snapshot and terminal transition in `workflow_runs`.
Statuses are `pending`, `running`, `succeeded`, `failed`, `partial`, `canceled`, and
`interrupted`. At process start, nonterminal executor rows become `interrupted` before
new runs are accepted; V3 does not claim replay/resume. Linked worker sessions remain
inspectable by exact id under existing ownership rules.

**WF-056** An active run exposes **Cancel**. Cancellation aborts the executor at a poll
boundary, terminates exact owned workers through the existing injected termination
dependency, persists `canceled`, and is idempotent. Natural terminal transitions and
cancellation races settle exactly once.

## 8. My Stoa integration

**WF-060** My Stoa can open a blank designer, prefill a specification-source form, or
request generation through the same workflow service. It never has a private graph
parser or execution path.

**WF-061** A My Stoa generation proposal opens as a new visual draft or a proposed new
`BuilderDoc` revision with a change summary. Applying it requires confirmation when the
canvas is dirty; subsequent editing stays visual and Start remains separate. No second
natural-language graph editor is added.

**WF-062** Commands that formerly returned templates or examples now open the saved
workflow list or blank designer. No replacement “recommended workflow” gallery is
added.

**WF-063** A workflow action response links to the definition and, only after explicit
Start, its run. Model text claiming a workflow has started without a server run id is
displayed as unverified prose, not state.

## 9. Errors, limits, and adversarial cases

The implementation MUST cover:

- missing, unreadable, empty, non-UTF-8, oversized, and changing specification files;
- symlink/junction escapes and foreign absolute Windows/POSIX paths;
- duplicate basenames in different subfolders without manifest collisions;
- malicious Markdown instructing the conductor to ignore policy or run commands;
- cyclic graphs, self-dependencies, duplicate ids, dangling output references, and
  more than 40 nodes;
- foreign static models, dynamic-model injection tokens, and providers unavailable at
  generation or Start;
- stale generation responses, dirty-canvas replacement, double Save/Start, concurrent
  tab revisions, cancellation during spawn, and process restart;
- generated graphs with no nodes, isolated nodes, excessive fan-out, or all nodes
  sharing a writable worktree;
- legacy template/example/playbook API calls after removal.

No error response includes specification contents, provider settings, credentials, or
an unbounded conductor reply. Logs record ids, digests, bounded validation codes, and
lifecycle events.

## 10. Workflow acceptance scenarios

1. **Blank:** create three nodes and two dependencies, save, reload, and verify the
   exact graph/revision; no template content appears.
2. **Single file:** generate from `specs.md`, inspect a valid editable draft, and
   assert zero worker/run records before Start.
3. **Folder:** import nested specifications in deterministic order, change one file,
   and verify a new source digest.
4. **Profiles:** same-for-all produces identical conductor/worker profiles; separate
   mode validates different harnesses without leaking a foreign model.
5. **Concurrency:** a ten-node graph with agent count two admits no more than two
   workers and respects dependencies.
6. **Start:** two Start retries sharing an idempotency key return one run pinned to
   the same revision.
7. **Cancellation/restart:** cancelling generation cleans up only its conductor;
   cancelling a run terminates its exact workers; restarting Stoa marks an active
   executor row `interrupted` and never resumes generation or execution implicitly.
8. **Migration:** an existing user graph remains runnable, shipped example/template
   content disappears, and no saved prompt executes during migration.
9. **Cross-platform:** the manifest, validation, argv, and run tests pass on Windows,
   macOS, and Linux without real agent binaries.
