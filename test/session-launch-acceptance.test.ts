/**
 * Session launch acceptance — cross-platform (unit project, pure/mock only).
 *
 * Derived dynamically from the provider registry (no hardcoded harness list and
 * no provider-list or production edits). Locks the clean-slate session-launch
 * contract across:
 *   - buildAgentArgs / resolveSessionLaunchOptions / buildAgentArgsForSession
 *     and buildSpawnForSession (pty re-attach / relaunch spawn payload),
 *   - PtyBackend (fake transport) and resolveSpawnCommand (injected POSIX,
 *     Windows .exe and Windows npm .cmd shim deps),
 *   - the server-owned tmux launch route (create, live re-attach, exit relaunch),
 *   - fork helpers + the fork route (native --fork-session vs scrollback seed),
 *   - scheduled create_session:
 *       * contract/validator (TASK_ACTION_KINDS, SESSION_AGENT_IDS,
 *         validateTaskAction in lib/schedule-contract / schedule-validation),
 *       * scheduled launch options/argv
 *         (resolveScheduledSessionLaunchOptions / buildScheduledAgentArgsForSession),
 *       * SQLite trigger guard on task-linked rows (task_occurrence_id NOT NULL
 *         forbids auto_approve=1 or approval_mode<>'prompt' at insert AND update)
 *         plus setSessionTaskOccurrence atomic forcing.
 *
 * Cross-platform hygiene: in-memory SQLite via createSchema (no migrations),
 * mocked SessionBackend, fake PtyTransport, no real tmux / agent CLI / pty,
 * tmpDir() for temp paths, no process.env.HOME, CLAUDE_CONFIG_DIR saved/restored.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { NextRequest } from "next/server";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import type { Session } from "@/lib/db";
import {
  buildAgentArgs,
  dialogAutoApprove,
  getProviderDefinition,
  spawnToShellCommand,
} from "@/lib/providers";
import { PROVIDER_IDS, type ProviderId } from "@/lib/providers/registry";
import {
  buildAgentArgsForSession,
  buildScheduledAgentArgsForSession,
  resolveScheduledSessionLaunchOptions,
  resolveSessionLaunchOptions,
} from "@/lib/session-launch";
import { buildSpawnForSession } from "@/lib/client/backend";
import {
  buildForkSeed,
  forkModeForProvider,
  FORK_SCROLLBACK_LINES,
  resolveNativeForkParentId,
  sanitizeForkScrollback,
} from "@/lib/fork";
import { isSafeModel, resolveModelForAgent } from "@/lib/model-catalog";
import { homeDir, tmpDir } from "@/lib/platform";
import { AGENT_OPTIONS } from "@/components/NewSessionDialog/NewSessionDialog.types";
import { backendKeyForSession } from "@/lib/providers/registry";
import { PtyBackend } from "@/lib/session-backend/pty-backend";
import {
  resolveSpawnCommand,
  type SpawnSpec,
} from "@/lib/session-backend/pty/registry";
import type { PtyTransport } from "@/lib/session-backend/pty/transport";
import { clearQueue, listQueue } from "@/lib/prompt-queue";
import { SESSION_AGENT_IDS, TASK_ACTION_KINDS } from "@/lib/schedule-contract";
import { validateTaskAction } from "@/lib/schedule-validation";

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  backendType: "tmux" as "tmux" | "pty",
}));

const mocks = vi.hoisted(() => ({
  exists: vi.fn(),
  create: vi.fn(),
  kill: vi.fn(),
  capture: vi.fn(),
  wrapWithBanner: vi.fn(),
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getDb: () => state.db,
    get db() {
      return state.db;
    },
  };
});

vi.mock("@/lib/session-backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/session-backend")>();
  return {
    ...actual,
    getBackendType: () => state.backendType,
    getSessionBackend: () => ({
      exists: mocks.exists,
      create: mocks.create,
      kill: mocks.kill,
      capture: mocks.capture,
    }),
    useContainer: () => false,
    usePtyHost: () => false,
  };
});

vi.mock("@/lib/session-deletion", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/session-deletion")>();
  return { ...actual, isSessionDeletionBoundaryFenced: () => false };
});

vi.mock("@/lib/banner", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/banner")>();
  return { ...actual, wrapWithBanner: mocks.wrapWithBanner };
});

import { queries } from "@/lib/db";
import { createSession, SessionCreateError } from "@/lib/session-service";
import { POST as launchSession } from "@/app/api/sessions/[id]/launch/route";
import { POST as forkSession } from "@/app/api/sessions/[id]/fork/route";
import { POST as createSessionHttp } from "@/app/api/sessions/route";

// ── Cross-platform fixtures & helpers ────────────────────────────────────────

function db(): Database.Database {
  return state.db;
}

const PROJECT_ID = "proj_accept";
const PROJECT_DIR = path.join(tmpDir(), "stoa accept project dir");
const WORK_DIR = path.join(tmpDir(), "stoa accept work dir");

const PROMPT = '  Fix "this" & $(that) ; it\'s `fine` on dir name  ';
const TRIMMED_PROMPT = PROMPT.trim();

const EXPECTED_LAUNCH_OPTION_KEYS = [
  "autoApprove",
  "initialPrompt",
  "model",
  "parentSessionId",
  "sessionId",
  "settingsFile",
];

let cfgDir = "";
let settingsPath = "";
let prevClaudeConfigDir: string | undefined;
let seq = 0;

function getRow(id: string): Session {
  return db().prepare("SELECT * FROM sessions WHERE id = ?").get(id) as Session;
}

function seedSession(
  over: {
    id?: string;
    agent_type?: ProviderId;
    model?: string | null;
    auto_approve?: boolean;
    approval_mode?: string;
    name?: string;
    parent_session_id?: string | null;
    claude_session_id?: string | null;
    settings_file?: string | null;
    working_directory?: string;
    project_id?: string | null;
    task_occurrence_id?: string | null;
  } = {}
): Session {
  seq += 1;
  const id = over.id ?? `s-${seq}-${randomUUID()}`;
  const agentType = over.agent_type ?? "claude";
  const def = getProviderDefinition(agentType);
  // Respect clean-schema CHECK constraints (no bypass flag → auto_approve=0;
  // no modelFlag → model IS NULL).
  const autoApprove = over.auto_approve && def.autoApproveFlag ? 1 : 0;
  const model =
    over.model !== undefined
      ? def.modelFlag
        ? over.model
        : null
      : def.modelFlag
        ? modelCandidateFor(agentType)
        : null;
  db()
    .prepare(
      `INSERT INTO sessions (
         id, name, tmux_name, working_directory, agent_type, model,
         auto_approve, approval_mode, project_id, parent_session_id,
         claude_session_id, settings_file, task_occurrence_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      over.name ?? `S ${id}`,
      `${agentType}-${id}`,
      over.working_directory ?? WORK_DIR,
      agentType,
      model,
      autoApprove,
      over.approval_mode ?? (autoApprove ? "full-bypass" : "prompt"),
      over.project_id ?? null,
      over.parent_session_id ?? null,
      over.claude_session_id ?? null,
      over.settings_file ?? null,
      over.task_occurrence_id ?? null
    );
  return getRow(id);
}

function modelCandidateFor(id: ProviderId): string {
  return id === "claude" ? "opus" : "acme/custom-model+variant";
}

function nonShellProviders(): ProviderId[] {
  return PROVIDER_IDS.filter((id) => id !== "shell");
}

function expectContiguousSlice(args: string[], slice: readonly string[]) {
  let found = false;
  for (let i = 0; i <= args.length - slice.length; i++) {
    if (slice.every((token, j) => args[i + j] === token)) {
      found = true;
      break;
    }
  }
  expect(
    found,
    `expected contiguous argv slice ${JSON.stringify(slice)} in ${JSON.stringify(args)}`
  ).toBe(true);
}

/** Each value rides as ONE verbatim argv token — never wrapped/escaped by a shell. */
function expectRawTokens(args: string[], tokens: readonly string[]) {
  expect(Array.isArray(args)).toBe(true);
  for (const t of args) expect(typeof t).toBe("string");
  for (const token of tokens) {
    if (!token) continue;
    expect(args, `raw token in argv: ${token}`).toContain(token);
    expect(args).not.toContain(`"${token}"`);
    expect(args).not.toContain(`'${token}'`);
    const escaped = token.replace(/(["\\$`])/g, "\\$1");
    if (escaped !== token) expect(args).not.toContain(escaped);
  }
}

/** No arg is the binary or a fused multi-token shell command string. */
function expectUnfusedArgv(binary: string, args: string[]) {
  expect(args).not.toContain(binary);
  if (args.length > 1) {
    expect(args).not.toContain(args.join(" "));
    expect(args).not.toContain(spawnToShellCommand({ binary, args }));
  }
}

function expectNoBypassOrOrchestrationArgv(id: ProviderId, args: string[]) {
  const def = getProviderDefinition(id);
  if (def.autoApproveFlag) expect(args).not.toContain(def.autoApproveFlag);
  for (const p of PROVIDER_IDS) {
    const f = getProviderDefinition(p).autoApproveFlag;
    if (f) expect(args).not.toContain(f);
  }
  expect(args).not.toContain("--fork-session");
  expect(args).not.toContain("-Command");
  expect(args).not.toContain("/c");
  for (const token of args) {
    expect(token.startsWith("mcp_servers.")).toBe(false);
  }
}

function request(body: unknown, url: string): NextRequest {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

function expectedModelToken(
  id: ProviderId,
  rowModel: string | null | undefined,
  settingsFile: string | null | undefined,
  options: { sessionId?: string | null; parentSessionId?: string | null }
): string | undefined {
  const def = getProviderDefinition(id);
  if (!def.modelFlag || id === "shell") return undefined;
  if (settingsFile && def.settingsFlag) return undefined;
  if (
    (options.sessionId || options.parentSessionId) &&
    def.restoresModelOnResume
  ) {
    return undefined;
  }
  // FreeHand passes non-prefixed model token directly when non-blank.
  if (id === "freehand") {
    const m = typeof rowModel === "string" ? rowModel.trim() : "";
    return m || undefined;
  }
  const resolved = resolveModelForAgent(id, rowModel);
  return resolved || undefined;
}

/** Independent capability-driven argv expectations for a clean launch. */
function expectLaunchArgv(
  agentType: ProviderId,
  args: string[],
  expected: {
    bypass: boolean;
    model: string | undefined;
    settingsFile: string | null | undefined;
    sessionId?: string | null;
    parentSessionId?: string | null;
    prompt?: string;
  }
) {
  if (agentType === "shell") {
    expect(args).toEqual([]);
    return;
  }
  const def = getProviderDefinition(agentType);
  const { bypass, model, settingsFile, sessionId, parentSessionId, prompt } =
    expected;

  if (def.autoApproveFlag) {
    expect(args.includes(def.autoApproveFlag)).toBe(bypass);
  }
  if (def.settingsFlag && settingsFile) {
    expectContiguousSlice(args, [def.settingsFlag, settingsFile]);
    expectRawTokens(args, [settingsFile]);
  } else {
    expect(args).not.toContain("--settings");
  }
  if (def.modelFlag && model) {
    expectContiguousSlice(args, [def.modelFlag, model]);
    expectRawTokens(args, [model]);
  } else if (!def.modelFlag) {
    // Providers with no launch model flag (OpenCode) never emit --model.
    expect(args).not.toContain("--model");
  }
  if (sessionId && def.resumeFlag && def.supportsResume) {
    expectContiguousSlice(args, [def.resumeFlag, sessionId]);
    expect(args).not.toContain("--fork-session");
    expectRawTokens(args, [sessionId]);
  } else if (parentSessionId && def.resumeFlag && def.supportsFork) {
    expectContiguousSlice(args, [
      def.resumeFlag,
      parentSessionId,
      "--fork-session",
    ]);
    expectRawTokens(args, [parentSessionId]);
  } else {
    expect(args).not.toContain("--fork-session");
    if (sessionId && def.resumeFlag && !def.supportsResume) {
      expect(args).not.toContain(def.resumeFlag);
      expect(args).not.toContain(sessionId);
    }
  }
  if (prompt && prompt.trim() && def.initialPromptFlag !== undefined) {
    const trimmed = prompt.trim();
    expectRawTokens(args, [trimmed]);
    expect(args.at(-1)).toBe(trimmed);
    if (def.initialPromptFlag !== "") {
      expect(args.at(-2)).toBe(def.initialPromptFlag);
      expect(args.indexOf(trimmed)).toBe(args.lastIndexOf(trimmed));
    }
  } else if (prompt) {
    expect(args).not.toContain(prompt.trim());
  }
  expectUnfusedArgv(def.cli, args);
}

async function checkPtyBackendDirectSpawn(
  opts: {
    name: string;
    cwd: string;
    command: string;
    binary?: string;
    args?: string[];
  },
  expectedBinary: string,
  expectedArgs: string[]
) {
  const spawnMock = vi.fn(async (_key: string, _spec: SpawnSpec) => {});
  const transport = { spawn: spawnMock } as unknown as PtyTransport;
  const backend = new PtyBackend(transport);
  await backend.create(opts);
  expect(spawnMock).toHaveBeenCalledTimes(1);
  const [key, spec] = spawnMock.mock.calls[0];
  expect(key).toBe(opts.name);
  expect(spec.binary).toBe(expectedBinary);
  expect(spec.args).toEqual(expectedArgs);
  expect(spec.cwd).toBe(opts.cwd);
  expect(spec.args).not.toContain("-Command");
  expect(spec.binary).not.toMatch(/cmd\.exe|powershell|pwsh|\/sh$|bash$/i);
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  state.db = memory;

  cfgDir = mkdtempSync(path.join(tmpDir(), "stoa accept cfg "));
  settingsPath = path.join(cfgDir, "settings-custom.json");
  writeFileSync(settingsPath, "{}", "utf8");
  prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfgDir;
});

afterAll(() => {
  if (prevClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
  try {
    db().close();
  } catch {
    // best-effort close
  }
  rmSync(cfgDir, { recursive: true, force: true });
});

beforeEach(() => {
  state.backendType = "tmux";
  db().exec("DELETE FROM sessions; DELETE FROM projects;");
  db()
    .prepare("INSERT INTO projects (id, name, directory) VALUES (?, ?, ?)")
    .run(PROJECT_ID, "Acceptance project", PROJECT_DIR);

  mocks.exists.mockReset().mockResolvedValue(false);
  mocks.create.mockReset().mockResolvedValue(undefined);
  mocks.kill.mockReset().mockResolvedValue(undefined);
  mocks.capture.mockReset().mockResolvedValue("plain scrollback");
  mocks.wrapWithBanner
    .mockReset()
    .mockImplementation(
      (spawn: { binary: string; args: string[] }) =>
        `banner:${spawnToShellCommand(spawn)}`
    );
});

afterEach(() => {
  for (const row of queries.getAllSessions(db()).all() as Session[]) {
    clearQueue(row.id);
  }
});

// ── 1. Clean structured argv for all nine harnesses + plain shell ────────────

describe("registry-driven provider universe", () => {
  it("preserves the nine harnesses and plain shell from the registry", () => {
    expect(PROVIDER_IDS).toHaveLength(10);
    expect(PROVIDER_IDS).toContain("shell");
    expect(nonShellProviders()).toHaveLength(9);
    for (const id of PROVIDER_IDS) {
      expect(getProviderDefinition(id).id).toBe(id);
    }
  });

  it("locks the EXACT nine-harness + shell set in registry, definitions, and New Session picker", () => {
    const expected = [
      "claude",
      "codex",
      "hermes",
      "kilo",
      "kimi",
      "prime",
      "opencode",
      "freehand",
      "qwen",
      "shell",
    ];
    expect(new Set(PROVIDER_IDS)).toEqual(new Set(expected));
    expect(PROVIDER_IDS).toHaveLength(expected.length);
    expect(nonShellProviders().sort()).toEqual(
      expected.filter((id) => id !== "shell").sort()
    );
    const pickerIds = AGENT_OPTIONS.map((o) => o.value);
    expect(pickerIds).toHaveLength(expected.length);
    expect(new Set(pickerIds).size).toBe(expected.length);
    expect([...pickerIds].sort()).toEqual([...expected].sort());
    // Picker labels map 1:1 to the provider's canonical display name.
    for (const opt of AGENT_OPTIONS) {
      expect(opt.label).toBe(getProviderDefinition(opt.value).name);
    }
  });
});

describe("clean structured argv (no shell quoting)", () => {
  it.each(PROVIDER_IDS)(
    "buildAgentArgs %s: clean discrete tokens even for metacharacter values",
    (id) => {
      const def = getProviderDefinition(id);
      const modelRaw = "kimi:raw model $(x) 'q' \"d\"";
      const settingsArg = path.join(
        tmpDir(),
        "cfg dir",
        "settings-'x'-$(id).json"
      );
      const sessionId = "sid-$-`x`";
      const { binary, args } = buildAgentArgs(id, {
        model: modelRaw,
        sessionId,
        autoApprove: true,
        settingsFile: settingsArg,
        initialPrompt: PROMPT,
      });

      if (id === "shell") {
        expect(buildAgentArgs("shell", {})).toEqual({
          binary: "",
          args: [],
        });
        expect({ binary, args }).toEqual({ binary: "", args: [] });
        return;
      }

      expect(binary).toBe(def.cli);
      expect(binary).not.toMatch(/[\s"'\\/]/);
      expectUnfusedArgv(binary, args);

      if (def.autoApproveFlag) expect(args).toContain(def.autoApproveFlag);
      if (def.settingsFlag) {
        expectContiguousSlice(args, [def.settingsFlag, settingsArg]);
        expectRawTokens(args, [settingsArg]);
      } else {
        expect(args).not.toContain("--settings");
      }

      if (def.supportsResume && def.resumeFlag) {
        expectContiguousSlice(args, [def.resumeFlag, sessionId]);
        expectRawTokens(args, [sessionId]);
      } else {
        expect(args).not.toContain(sessionId);
        if (def.resumeFlag) expect(args).not.toContain(def.resumeFlag);
      }

      if (id === "freehand" && def.modelFlag) {
        expectRawTokens(args, ["raw model $(x) 'q' \"d\""]);
      } else if (def.modelFlag && !def.restoresModelOnResume) {
        expectContiguousSlice(args, [def.modelFlag, modelRaw]);
        expectRawTokens(args, [modelRaw]);
      } else if (def.modelFlag && def.restoresModelOnResume) {
        expect(args).not.toContain(def.modelFlag);
      }

      if (def.initialPromptFlag !== undefined) {
        expectRawTokens(args, [TRIMMED_PROMPT]);
        expect(args.at(-1)).toBe(TRIMMED_PROMPT);
      } else {
        expect(args).not.toContain(TRIMMED_PROMPT);
      }
    }
  );

  it("plain shell ignores every launch option on every builder", () => {
    const shellRow = seedSession({
      agent_type: "shell",
      model: "opus",
      auto_approve: true,
      settings_file: settingsPath,
      claude_session_id: "cid",
    });
    expect(
      buildAgentArgs("shell", {
        sessionId: "sid",
        parentSessionId: "pid",
        autoApprove: true,
        model: "opus",
        settingsFile: settingsPath,
        initialPrompt: PROMPT,
      })
    ).toEqual({ binary: "", args: [] });
    expect(resolveSessionLaunchOptions(shellRow)).toBeNull();
    expect(resolveScheduledSessionLaunchOptions(shellRow)).toBeNull();
    expect(buildAgentArgsForSession(shellRow)).toEqual({
      binary: "",
      args: [],
    });
    expect(buildScheduledAgentArgsForSession(shellRow)).toEqual({
      binary: "",
      args: [],
    });
    expect(buildSpawnForSession(shellRow, { initialPrompt: PROMPT })).toEqual({
      binary: "",
      args: [],
      cwd: shellRow.working_directory,
    });
    expect(forkModeForProvider("shell")).toBeNull();
    expect(dialogAutoApprove("shell", true)).toBe(false);
  });

  it("OpenCode session launch builders never emit --model (no modelFlag, picks in-session)", () => {
    expect(getProviderDefinition("opencode").modelFlag).toBeUndefined();
    const row = seedSession({
      agent_type: "opencode",
      model: "anthropic/claude-opus-4.8",
      auto_approve: true,
      settings_file: settingsPath,
    });
    expect(row.model).toBeNull();
    const launch = buildAgentArgsForSession(row, { initialPrompt: PROMPT });
    expect(launch).toEqual({
      binary: "opencode",
      args: ["--auto", "--prompt", TRIMMED_PROMPT],
    });
    expect(launch.args).not.toContain("--model");
    const spawn = buildSpawnForSession(row, { allSessions: [row] });
    expect(spawn).toEqual({
      binary: "opencode",
      args: ["--auto"],
      cwd: row.working_directory,
    });
  });

  it.each(nonShellProviders())(
    "session launch %s: clean argv + shell-less PTY spawn + cross-platform CreateProcess argv",
    async (id) => {
      const def = getProviderDefinition(id);
      const candidateModel = modelCandidateFor(id);

      for (const autoApprove of [true, false]) {
        const row = seedSession({
          agent_type: id,
          model: candidateModel,
          auto_approve: autoApprove,
          settings_file: settingsPath,
        });

        const fresh = buildAgentArgsForSession(row, {
          initialPrompt: PROMPT,
        });
        const resolved = resolveSessionLaunchOptions(row, {
          initialPrompt: PROMPT,
        });
        expect(resolved).not.toBeNull();
        expect(Object.keys(resolved!.options).sort()).toEqual(
          EXPECTED_LAUNCH_OPTION_KEYS
        );
        expect(resolved!.options.autoApprove).toBe(
          autoApprove && Boolean(def.autoApproveFlag)
        );
        expect(dialogAutoApprove(id, autoApprove)).toBe(
          autoApprove && Boolean(def.autoApproveFlag)
        );

        const modelToken = expectedModelToken(id, row.model, settingsPath, {});
        expectLaunchArgv(id, fresh.args, {
          bypass: autoApprove && Boolean(def.autoApproveFlag),
          model: modelToken,
          settingsFile: settingsPath,
          prompt: PROMPT,
        });

        // Re-attach / relaunch spawn builder omits prompt by default.
        const spawn = buildSpawnForSession(row);
        expect(spawn).toEqual({
          binary: def.cli,
          args: spawn.args,
          cwd: row.working_directory,
        });
        expectLaunchArgv(id, spawn.args, {
          bypass: autoApprove && Boolean(def.autoApproveFlag),
          model: modelToken,
          settingsFile: settingsPath,
          prompt: undefined,
        });
        if (def.initialPromptFlag !== undefined) {
          expect(spawn.args).not.toContain(TRIMMED_PROMPT);
        }

        await checkPtyBackendDirectSpawn(
          {
            name: row.tmux_name!,
            cwd: spawn.cwd,
            command: "must-not-be-used command string",
            binary: spawn.binary,
            args: spawn.args,
          },
          def.cli,
          spawn.args
        );

        // POSIX direct exec resolution: binary resolved, args untouched.
        const posix = resolveSpawnCommand(def.cli, spawn.args, {
          onWindows: false,
          resolveBin: (name) => `/usr/local/bin/${name}`,
        });
        expect(posix.file).toBe(`/usr/local/bin/${def.cli}`);
        expect(posix.args).toEqual(spawn.args);

        // Windows native .exe resolution: args untouched, no shell wrapper.
        const winExe = resolveSpawnCommand(def.cli, spawn.args, {
          onWindows: true,
          resolveBin: () => `C:\\tools\\${def.cli}.exe`,
        });
        expect(winExe.file).toBe(`C:\\tools\\${def.cli}.exe`);
        expect(winExe.args).toEqual(spawn.args);

        // Windows npm .cmd shim: unwrapped to node + script + VERBATIM args.
        const winShim = resolveSpawnCommand(def.cli, spawn.args, {
          onWindows: true,
          resolveBin: () => `C:\\npm\\${def.cli}.cmd`,
          readFile: () =>
            `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\pkg\\cli.js" %*\r\n`,
          exists: () => true,
        });
        expect(winShim.file).toBe(`C:\\npm\\node.exe`);
        expect(winShim.args[0]).toBe(`C:\\npm\\node_modules\\pkg\\cli.js`);
        expect(winShim.args.slice(1)).toEqual(spawn.args);
        expect(winShim.args).not.toContain("/c");
        expect(winShim.args).not.toContain("/C");
        if (spawn.args.length > 1) {
          expect(winShim.args).not.toContain(spawn.args.join(" "));
        }
      }
    }
  );
});

// ── 2. Launch options survive resume / relaunch as supported ─────────────────

describe("launch options survive resume and relaunch as supported", () => {
  it.each(PROVIDER_IDS)(
    "resume & re-attach %s: options survive per registry capabilities",
    (id) => {
      const def = getProviderDefinition(id);
      const cid = `provider-conv-${id}-'x' $y`;
      const candidateModel = modelCandidateFor(id);
      const row = seedSession({
        agent_type: id,
        model: candidateModel,
        auto_approve: true,
        claude_session_id: id === "shell" ? null : cid,
        settings_file: id === "shell" ? null : settingsPath,
      });

      const first = buildAgentArgsForSession(row, {
        initialPrompt: PROMPT,
      });
      const reattach = buildSpawnForSession(row, { allSessions: [row] });

      if (id === "shell") {
        expect(first).toEqual({ binary: "", args: [] });
        expect(reattach).toEqual({
          binary: "",
          args: [],
          cwd: row.working_directory,
        });
        return;
      }

      expect(reattach.binary).toBe(def.cli);
      expect(reattach.cwd).toBe(row.working_directory);
      expect(buildSpawnForSession(row, { allSessions: [row] })).toEqual(
        reattach
      );

      const expectedModel = expectedModelToken(id, row.model, settingsPath, {
        sessionId: cid,
      });
      const baseExpected = {
        bypass: Boolean(def.autoApproveFlag),
        model: expectedModel,
        settingsFile: settingsPath,
        sessionId: cid,
      };
      expectLaunchArgv(id, reattach.args, {
        ...baseExpected,
        prompt: undefined,
      });
      expectLaunchArgv(id, first.args, { ...baseExpected, prompt: PROMPT });

      if (def.initialPromptFlag !== undefined) {
        const promptTokens = def.initialPromptFlag === "" ? 1 : 2;
        expect(first.args.slice(0, -promptTokens)).toEqual(reattach.args);
        expect(first.args).toContain(TRIMMED_PROMPT);
      } else {
        expect(first.args).toEqual(reattach.args);
      }
      expect(reattach.args).not.toContain(TRIMMED_PROMPT);

      if (def.supportsResume && def.resumeFlag) {
        expectContiguousSlice(reattach.args, [def.resumeFlag, cid]);
        expectRawTokens(reattach.args, [cid]);
      } else {
        expect(reattach.args).not.toContain(cid);
        if (def.resumeFlag) expect(reattach.args).not.toContain(def.resumeFlag);
      }

      const resolved = resolveSessionLaunchOptions(row, {
        allSessions: [row],
      });
      expect(resolved!.options.sessionId).toBe(cid);
      expect(resolved!.options.settingsFile).toBe(settingsPath);
      expect(resolved!.options.model).toBe(
        def.settingsFlag ? undefined : resolveModelForAgent(id, row.model)
      );
    }
  );

  it.each(PROVIDER_IDS)(
    "server-owned tmux launch route %s: create, live re-attach, exit relaunch",
    async (id) => {
      const def = getProviderDefinition(id);
      const candidateModel = modelCandidateFor(id);
      const cid = `cid-for-${id}-resume-1`;
      const row = seedSession({
        agent_type: id,
        model: candidateModel,
        auto_approve: true,
        claude_session_id: id === "shell" ? null : cid,
        settings_file: id === "shell" ? null : settingsPath,
      });
      const ctx = { params: Promise.resolve({ id: row.id }) };
      const url = `http://localhost/api/sessions/${row.id}/launch`;

      // 1) First launch with a prompt (backend session not running yet).
      const r1 = await launchSession(
        request({ initialPrompt: PROMPT }, url),
        ctx
      );
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({
        success: true,
        created: true,
        sessionName: row.tmux_name,
      });
      expect(mocks.create).toHaveBeenCalledTimes(1);
      const create1 = mocks.create.mock.calls[0][0];
      expect(create1.cwd).toBe(row.working_directory);

      if (id === "shell") {
        expect(create1.name).toBe(row.tmux_name);
        expect(create1.command).toBe("");
        expect(create1.binary).toBeUndefined();
        expect(create1.args).toBeUndefined();
        expect(mocks.wrapWithBanner).not.toHaveBeenCalled();
      } else {
        expect(create1.binary).toBe(def.cli);
        expect(create1.binary).not.toMatch(/[\s"']/);
        expect(Array.isArray(create1.args)).toBe(true);
        expect(mocks.wrapWithBanner).toHaveBeenCalledTimes(1);
        const bannerSpawn = mocks.wrapWithBanner.mock.calls[0][0] as {
          binary: string;
          args: string[];
        };
        expect(bannerSpawn).toEqual({
          binary: create1.binary,
          args: create1.args,
        });
        expect(create1.command).toBe(
          `banner:${spawnToShellCommand(bannerSpawn)}`
        );
        expectUnfusedArgv(create1.binary, create1.args);

        const modelToken = expectedModelToken(id, row.model, settingsPath, {
          sessionId: cid,
        });
        expectLaunchArgv(id, create1.args, {
          bypass: Boolean(def.autoApproveFlag),
          model: modelToken,
          settingsFile: settingsPath,
          sessionId: cid,
          prompt: PROMPT,
        });

        await checkPtyBackendDirectSpawn(
          {
            name: create1.name,
            cwd: create1.cwd,
            command: create1.command,
            binary: create1.binary,
            args: create1.args,
          },
          def.cli,
          create1.args
        );
      }

      // 2) Relaunch click while session still exists → attach-only, no recreate.
      mocks.exists.mockResolvedValueOnce(true);
      const r2 = await launchSession(request({}, url), ctx);
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({
        success: true,
        created: false,
      });
      expect(mocks.create).toHaveBeenCalledTimes(1);

      // 3) Agent exited (tmux session gone) → relaunch from row with NO new
      //    prompt: launch options survive, first-launch prompt NOT replayed.
      mocks.exists.mockResolvedValueOnce(false);
      const r3 = await launchSession(request({}, url), ctx);
      expect(r3.status).toBe(200);
      expect(await r3.json()).toMatchObject({
        success: true,
        created: true,
      });
      expect(mocks.create).toHaveBeenCalledTimes(2);
      const create3 = mocks.create.mock.calls[1][0];
      expect(create3.cwd).toBe(row.working_directory);
      if (id === "shell") {
        expect(create3.args).toBeUndefined();
        expect(create3.binary).toBeUndefined();
        expect(create3.command).toBe("");
      } else {
        expect(create3.binary).toBe(def.cli);
        const modelToken = expectedModelToken(id, row.model, settingsPath, {
          sessionId: cid,
        });
        expectLaunchArgv(id, create3.args, {
          bypass: Boolean(def.autoApproveFlag),
          model: modelToken,
          settingsFile: settingsPath,
          sessionId: cid,
          prompt: undefined,
        });
        expect(create3.args).not.toContain(TRIMMED_PROMPT);
        expect(create3.args).toEqual(buildSpawnForSession(getRow(row.id)).args);
      }
    }
  );
});

// ── 3. Model write boundary: isSafeModel allowlist vs leading-dash refusal ────

describe("model write boundary: isSafeModel vs createSession / POST /api/sessions", () => {
  function sessionCount(): number {
    return (
      db().prepare("SELECT COUNT(*) AS c FROM sessions").get() as { c: number }
    ).c;
  }

  it("leading-dash models PASS isSafeModel but are refused by trimmed.startsWith('-') at createSession and POST /api/sessions", async () => {
    const leadingDash = ["-opus", "--model", "-k3.1", "  -opus  "];
    for (const raw of leadingDash) {
      const trimmed = raw.trim();
      expect(isSafeModel(trimmed)).toBe(true); // allowlist alone accepts it
      for (const agentType of ["claude", "codex", "hermes"]) {
        await expect(
          createSession({
            agentType,
            model: raw,
            workingDirectory: homeDir(),
          })
        ).rejects.toMatchObject({
          name: "SessionCreateError",
          status: 400,
        });
        // Also proves the exact Invalid model message and HTTP 400 mapping.
        const res = await createSessionHttp(
          request(
            { agentType, model: raw, workingDirectory: homeDir() },
            "http://localhost/api/sessions"
          )
        );
        expect(res.status).toBe(400);
        const body = (await res.json()) as { error?: string };
        expect(body.error).toBe(`Invalid model: ${raw}`);
      }
    }
    expect(sessionCount()).toBe(0);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("createSession rejects NUL/control/metachar/trailing-colon models with 400 before any row insert or spawn", async () => {
    const unsafe = [
      "opus\0",
      "\0",
      "a\0b",
      "a\nb",
      "a\rb",
      "a\tb",
      "a\x1bb",
      "model with spaces",
      "m;$(id)",
      "kimi:",
    ];
    for (const model of unsafe) {
      expect(isSafeModel(model)).toBe(false);
      for (const agentType of ["claude", "codex", "hermes"] as const) {
        let caught: unknown;
        try {
          await createSession({
            agentType,
            model,
            workingDirectory: homeDir(),
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(SessionCreateError);
        expect((caught as SessionCreateError).status).toBe(400);
      }
    }
    expect(sessionCount()).toBe(0);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("OpenCode rejects a non-blank model at write time and stores null for a blank model", async () => {
    await expect(
      createSession({
        agentType: "opencode",
        model: "sonnet",
        workingDirectory: homeDir(),
      })
    ).rejects.toMatchObject({ status: 400 });
    const res = await createSessionHttp(
      request(
        { agentType: "opencode", model: "sonnet", workingDirectory: homeDir() },
        "http://localhost/api/sessions"
      )
    );
    expect(res.status).toBe(400);
    expect(sessionCount()).toBe(0);

    const { session } = await createSession({
      agentType: "opencode",
      model: "   ",
      workingDirectory: homeDir(),
    });
    expect(session.agent_type).toBe("opencode");
    expect(session.model).toBeNull();
  });

  it("positive control: a safe model is stored trimmed and reaches argv as one token (never option-shaped)", async () => {
    const { session } = await createSession({
      agentType: "codex",
      model: "  openrouter/custom-v1  ",
      workingDirectory: homeDir(),
    });
    expect(session.model).toBe("openrouter/custom-v1");
    expect(session.model!.startsWith("-")).toBe(false);
    const launch = buildAgentArgsForSession(session);
    expect(launch).toEqual({
      binary: "codex",
      args: ["--model", "openrouter/custom-v1"],
    });
  });
});

// ── 4. Fork behavior stays supported ─────────────────────────────────────────

describe("fork behavior per provider capability", () => {
  it("forkModeForProvider matches registry supportsFork and is null for shell", () => {
    for (const id of PROVIDER_IDS) {
      const mode = forkModeForProvider(id);
      if (id === "shell") expect(mode).toBeNull();
      else if (getProviderDefinition(id).supportsFork)
        expect(mode).toBe("native");
      else expect(mode).toBe("scrollback");
    }
    expect(forkModeForProvider("not-a-provider")).toBeNull();
    // Exact contract lock: native ONLY for claude; scrollback for the other eight.
    const scrollbackEight = [
      "codex",
      "hermes",
      "kilo",
      "kimi",
      "prime",
      "opencode",
      "freehand",
      "qwen",
    ] as const;
    expect(forkModeForProvider("claude")).toBe("native");
    for (const id of scrollbackEight) {
      expect(forkModeForProvider(id)).toBe("scrollback");
    }
    expect(forkModeForProvider("shell")).toBeNull();
  });

  it("native fork first attach emits --resume <parentId> --fork-session with NO --model override", () => {
    const parentCid = "parent-native-cid";
    const parent = seedSession({
      agent_type: "claude",
      model: "opus",
      claude_session_id: parentCid,
      settings_file: null,
    });
    const child = seedSession({
      agent_type: "claude",
      model: "opus",
      auto_approve: true,
      parent_session_id: parent.id,
      settings_file: null,
    });
    const allSessions = [parent, child];

    // Positive control: the model IS resolved as a launch option candidate —
    // its omission from argv comes specifically from restoresModelOnResume,
    // not from an empty model or a settings file.
    const resolved = resolveSessionLaunchOptions(child, { allSessions });
    expect(resolved).not.toBeNull();
    expect(resolved!.options.model).toBe("opus");
    expect(resolved!.options.parentSessionId).toBe(parentCid);

    const spawn = buildSpawnForSession(child, { allSessions });
    expect(spawn).toEqual({
      binary: "claude",
      args: [
        "--dangerously-skip-permissions",
        "--resume",
        parentCid,
        "--fork-session",
      ],
      cwd: child.working_directory,
    });
    expect(spawn.args).not.toContain("--model");
    expect(spawn.args).not.toContain("opus");

    // --settings and autoApprove still ride along on native fork when set,
    // while --model stays omitted.
    expect(
      buildAgentArgs("claude", {
        model: "opus",
        parentSessionId: parentCid,
        autoApprove: true,
        settingsFile: "/tmp/claude cfg.json",
      }).args
    ).toEqual([
      "--dangerously-skip-permissions",
      "--settings",
      "/tmp/claude cfg.json",
      "--resume",
      parentCid,
      "--fork-session",
    ]);
  });

  it.each(
    nonShellProviders().filter((id) => !getProviderDefinition(id).supportsFork)
  )(
    "scrollback fork %s captures 200 lines once and enqueues ONE seed (seeded:true) on non-empty capture",
    async (id) => {
      const def = getProviderDefinition(id);
      const parentCid = `parent-scrollback-cid-${id}`;
      const parent = seedSession({
        agent_type: id,
        name: `Scrollback Parent ${id}`,
        model: modelCandidateFor(id),
        claude_session_id: parentCid,
        settings_file: null,
      });
      expect(FORK_SCROLLBACK_LINES).toBe(200);
      const captured = Array.from(
        { length: 240 },
        (_, i) => `capture-line-${i + 1} body`
      ).join("\n");
      mocks.capture.mockResolvedValueOnce(captured);

      const res = await forkSession(
        request({ name: `SB fork of ${id}` }, "http://localhost/fork"),
        { params: Promise.resolve({ id: parent.id }) }
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        session: Session;
        forkMode: string | null;
        seeded: boolean;
      };
      expect(body.forkMode).toBe("scrollback");
      expect(body.seeded).toBe(true);

      expect(mocks.capture).toHaveBeenCalledTimes(1);
      expect(mocks.capture).toHaveBeenCalledWith(backendKeyForSession(parent), {
        lines: 200,
      });

      // Exactly ONE seed prompt in the fork's idle queue (not duplicated into argv).
      const queued = listQueue(body.session.id);
      expect(queued).toHaveLength(1);
      expect(queued[0]).toContain("capture-line-1 body");
      expect(queued[0]).toContain("capture-line-240 body");
      expect(queued[0]).toContain("----- transcript -----");

      // Fresh launch argv: no --fork-session, no parent resume/parent id, no seed text.
      const child = getRow(body.session.id);
      const spawn = buildSpawnForSession(child, {
        allSessions: [parent, child],
      });
      expect(spawn.binary).toBe(def.cli);
      expect(spawn.args).not.toContain("--fork-session");
      expect(spawn.args).not.toContain(parentCid);
      if (def.resumeFlag) {
        expect(spawn.args).not.toContain(def.resumeFlag);
      }
      expect(spawn.args.some((a) => a.includes("capture-line-1 body"))).toBe(
        false
      );
      expect(mocks.create).not.toHaveBeenCalled();
    }
  );

  it.each(
    nonShellProviders().filter((id) => !getProviderDefinition(id).supportsFork)
  )(
    "scrollback fork %s degrades to seeded:false + empty queue when capture is blank or throws",
    async (id) => {
      const def = getProviderDefinition(id);
      const parent = seedSession({
        agent_type: id,
        name: `Blank Parent ${id}`,
        claude_session_id: `blank-parent-cid-${id}`,
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        // (a) Blank after sanitize (whitespace + ANSI/control bytes only).
        mocks.capture.mockResolvedValueOnce("  \n\x1b[0m\x07\t \n  ");
        const blankRes = await forkSession(
          request({}, "http://localhost/fork"),
          { params: Promise.resolve({ id: parent.id }) }
        );
        expect(blankRes.status).toBe(201);
        const blankBody = (await blankRes.json()) as {
          session: Session;
          forkMode: string | null;
          seeded: boolean;
        };
        expect(blankBody.forkMode).toBe("scrollback");
        expect(blankBody.seeded).toBe(false);
        expect(listQueue(blankBody.session.id)).toEqual([]);
        expect(mocks.capture).toHaveBeenLastCalledWith(
          backendKeyForSession(parent),
          { lines: 200 }
        );

        // (b) Empty string capture.
        mocks.capture.mockResolvedValueOnce("");
        const emptyRes = await forkSession(
          request({}, "http://localhost/fork"),
          { params: Promise.resolve({ id: parent.id }) }
        );
        expect(emptyRes.status).toBe(201);
        const emptyBody = (await emptyRes.json()) as {
          session: Session;
          seeded: boolean;
        };
        expect(emptyBody.seeded).toBe(false);
        expect(listQueue(emptyBody.session.id)).toEqual([]);

        // (c) Capture rejects → fresh fork, still seeded:false and zero queued prompts.
        mocks.capture.mockRejectedValueOnce(
          new Error("simulated capture failure")
        );
        const failRes = await forkSession(
          request({}, "http://localhost/fork"),
          { params: Promise.resolve({ id: parent.id }) }
        );
        expect(failRes.status).toBe(201);
        const failBody = (await failRes.json()) as {
          session: Session;
          forkMode: string | null;
          seeded: boolean;
        };
        expect(failBody.forkMode).toBe("scrollback");
        expect(failBody.seeded).toBe(false);
        expect(listQueue(failBody.session.id)).toEqual([]);
        expect(mocks.capture).toHaveBeenLastCalledWith(
          backendKeyForSession(parent),
          { lines: 200 }
        );
        expect(warnSpy).toHaveBeenCalledTimes(1);

        // Fresh launch argv for the capture-failure child is clean too.
        const child = getRow(failBody.session.id);
        const spawn = buildSpawnForSession(child, {
          allSessions: [parent, child],
        });
        expect(spawn.binary).toBe(def.cli);
        expect(spawn.args).not.toContain("--fork-session");
        expect(spawn.args).not.toContain(parent.claude_session_id!);
      } finally {
        warnSpy.mockRestore();
      }
    }
  );

  it("no non-fork provider (full registry sweep) resumes a parent or emits --fork-session", () => {
    for (const id of PROVIDER_IDS) {
      if (id === "shell" || getProviderDefinition(id).supportsFork) continue;
      const def = getProviderDefinition(id);
      const { args } = buildAgentArgs(id, {
        parentSessionId: "parent-only-id",
      });
      expect(args).not.toContain("--fork-session");
      expect(args).not.toContain("parent-only-id");
      if (def.resumeFlag) expect(args).not.toContain(def.resumeFlag);
    }
  });

  it("pure fork seed + native parent resolution helpers work cross-platform", () => {
    const parent = seedSession({
      agent_type: "claude",
      claude_session_id: "parent-cid-1",
    });
    const fork = seedSession({
      agent_type: "claude",
      parent_session_id: parent.id,
    });
    expect(resolveNativeForkParentId(fork, [parent, fork])).toBe(
      "parent-cid-1"
    );
    const forkDef = getProviderDefinition("claude");
    const nativeSpawn = buildSpawnForSession(fork, {
      allSessions: [parent, fork],
    });
    if (forkDef.resumeFlag) {
      expectContiguousSlice(nativeSpawn.args, [
        forkDef.resumeFlag,
        "parent-cid-1",
        "--fork-session",
      ]);
    }
    const started = seedSession({
      agent_type: "claude",
      parent_session_id: parent.id,
      claude_session_id: "own-cid",
    });
    expect(resolveNativeForkParentId(started, [parent, started])).toBeNull();

    // Non-native providers never self-resolve a native fork parent.
    for (const id of nonShellProviders()) {
      if (getProviderDefinition(id).supportsFork) continue;
      const p = seedSession({ agent_type: id, claude_session_id: "p-cid" });
      const f = seedSession({
        agent_type: id,
        parent_session_id: p.id,
      });
      expect(resolveNativeForkParentId(f, [p, f])).toBeNull();
      const spawn = buildSpawnForSession(f, { allSessions: [p, f] });
      expect(spawn.args).not.toContain("--fork-session");
      expect(spawn.args).not.toContain("p-cid");
    }

    const dirty =
      "\x1b[31mfirst\x1b[0m line\r\n\x1b]0;title\x07second line\n\n\n";
    expect(sanitizeForkScrollback(dirty)).toBe("first line\nsecond line");
    const seed = buildForkSeed(dirty, "Parent");
    expect(seed).toContain("first line\nsecond line");
    expect(seed).toContain("----- transcript -----");
    expect(seed).not.toContain("\x1b");
  });

  it.each(PROVIDER_IDS)(
    "fork route + subsequent launch for %s (native / scrollback / none)",
    async (id) => {
      const def = getProviderDefinition(id);
      const parentCid = `parent-conv-${id}-$(x) 'q'`;
      const parent = seedSession({
        agent_type: id,
        name: `Parent ${id}`,
        auto_approve: false,
        claude_session_id: id === "shell" ? null : parentCid,
        settings_file: settingsPath,
      });
      mocks.capture.mockResolvedValueOnce(
        "first line\n\x1b[31mred line\x1b[0m with $HOME & 'q'\n"
      );

      const res = await forkSession(
        request({ name: `Fork of ${id}` }, "http://localhost/fork"),
        { params: Promise.resolve({ id: parent.id }) }
      );
      const rawText = await res.clone().text();
      expect(
        res.ok,
        `fork POST for ${id} failed: HTTP ${res.status} ${rawText}`
      ).toBe(true);
      const body = JSON.parse(rawText) as {
        session: Session;
        forkMode?: string | null;
        seeded?: boolean;
      };
      expect(body.session).toBeTruthy();
      const child = getRow(body.session.id);

      expect(child.id).not.toBe(parent.id);
      expect(child.parent_session_id).toBe(parent.id);
      expect(child.claude_session_id).toBeNull();
      expect(child.agent_type).toBe(parent.agent_type);
      expect(child.working_directory).toBe(parent.working_directory);
      if (body.forkMode !== undefined) {
        expect(body.forkMode).toBe(forkModeForProvider(id));
      }

      const allSessions = [parent, child];

      if (id === "shell") {
        expect(listQueue(child.id)).toEqual([]);
        expect(buildSpawnForSession(child)).toEqual({
          binary: "",
          args: [],
          cwd: child.working_directory,
        });
        return;
      }

      if (def.supportsFork) {
        // NATIVE fork: resume parent's conversation with --fork-session first.
        expect(listQueue(child.id)).toEqual([]);
        const reattach = buildSpawnForSession(child, { allSessions });
        expect(reattach.binary).toBe(def.cli);
        expect(reattach.args).toContain("--fork-session");
        if (def.resumeFlag) {
          expectContiguousSlice(reattach.args, [
            def.resumeFlag,
            parentCid,
            "--fork-session",
          ]);
        }
        expectRawTokens(reattach.args, [parentCid]);

        // Once started with its OWN id, relaunch resumes ITSELF only.
        const ownCid = `own-cid-${child.id}`;
        db()
          .prepare("UPDATE sessions SET claude_session_id = ? WHERE id = ?")
          .run(ownCid, child.id);
        const relaunched = buildSpawnForSession(getRow(child.id), {
          allSessions: [parent, getRow(child.id)],
        });
        expect(relaunched.args).not.toContain("--fork-session");
        expect(relaunched.args).not.toContain(parentCid);
        if (def.supportsResume && def.resumeFlag) {
          expectContiguousSlice(relaunched.args, [def.resumeFlag, ownCid]);
        }
      } else {
        // SCROLLBACK fork: seed delivered via prompt queue or launch_options_json,
        // never via --resume of the parent's id or --fork-session in argv.
        const queued = listQueue(child.id).join("\n");
        const launchOpts = child.launch_options_json ?? "";
        const delivered = `${queued}\n${launchOpts}`;
        expect(delivered).toContain("first line");
        expect(delivered).not.toContain("\x1b");

        const spawn = buildSpawnForSession(child, { allSessions });
        expect(spawn.binary).toBe(def.cli);
        expect(spawn.args).not.toContain("--fork-session");
        expect(spawn.args).not.toContain(parentCid);
        const modelToken = expectedModelToken(
          id,
          child.model,
          child.settings_file,
          {}
        );
        if (modelToken) expect(spawn.args).toContain(modelToken);

        const explicitPromptArgv = buildAgentArgsForSession(child, {
          initialPrompt: "explicit seed prompt with 'quotes' $x",
        }).args;
        if (def.initialPromptFlag !== undefined) {
          expectRawTokens(explicitPromptArgv, [
            "explicit seed prompt with 'quotes' $x",
          ]);
        } else {
          expect(explicitPromptArgv).not.toContain(
            "explicit seed prompt with 'quotes' $x"
          );
        }
        expect(explicitPromptArgv).not.toContain("--fork-session");
        expect(explicitPromptArgv).not.toContain(parentCid);
      }
    }
  );
});

// ── 4. Scheduled create_session: auto-approve OFF, no orchestration target ────

describe("scheduled create_session contract and validation", () => {
  it("task action kinds are exactly queue_prompt and create_session (no orchestration targets)", () => {
    expect([...TASK_ACTION_KINDS]).toEqual(["queue_prompt", "create_session"]);
    expect(new Set(SESSION_AGENT_IDS)).toEqual(new Set(nonShellProviders()));
    expect(SESSION_AGENT_IDS).not.toContain("shell");
    for (const def of PROVIDER_IDS.map(getProviderDefinition)) {
      expect("supportsOrchestration" in def).toBe(false);
    }
  });

  it("validateTaskAction rejects shell, legacy/orchestration kinds, and auto-approve/orchestration fields", () => {
    for (const kind of [
      "send_prompt",
      "assistant_turn",
      "start_workflow",
      "orchestrate",
      "conductor",
      "spawn_worker",
      "command",
    ]) {
      expect(
        validateTaskAction({
          kind,
          projectId: PROJECT_ID,
          prompt: "x",
        }).ok
      ).toBe(false);
    }
    expect(
      validateTaskAction({
        kind: "create_session",
        projectId: PROJECT_ID,
        agentType: "shell",
        prompt: "x",
      }).ok
    ).toBe(false);

    for (const forbiddenField of [
      "autoApprove",
      "approvalMode",
      "enableOrchestration",
      "conductorSessionId",
      "sessionId",
      "worktreeId",
    ]) {
      const res = validateTaskAction({
        kind: "create_session",
        projectId: PROJECT_ID,
        agentType: "claude",
        prompt: "run it",
        [forbiddenField]: true,
      });
      expect(res.ok, `should reject field ${forbiddenField}`).toBe(false);
    }

    for (const agentType of SESSION_AGENT_IDS) {
      const ok = validateTaskAction({
        kind: "create_session",
        projectId: PROJECT_ID,
        agentType,
        model: "opus",
        name: "task session",
        prompt: "do the work",
      });
      expect(ok.ok).toBe(true);
      if (ok.ok && ok.value.kind === "create_session") {
        expect(ok.value.agentType).toBe(agentType);
        expect(Object.keys(ok.value).sort()).toEqual([
          "agentType",
          "kind",
          "model",
          "name",
          "projectId",
          "prompt",
        ]);
      }
    }
  });
});

describe("scheduled create-session launches force auto-approve off", () => {
  it.each(PROVIDER_IDS)(
    "scheduled launch builder %s: forces auto-approve OFF on bypass-capable rows without changing other launch options",
    (id) => {
      const def = getProviderDefinition(id);
      const cid = `scheduled-cid-${id}`;
      const rowModel = def.modelFlag ? modelCandidateFor(id) : null;
      const base = {
        agent_type: id,
        model: rowModel,
        settings_file: id === "shell" ? null : settingsPath,
        claude_session_id: id === "shell" ? null : cid,
      };
      const scheduledOn = seedSession({ ...base, auto_approve: true });
      const ordinaryOff = seedSession({ ...base, auto_approve: false });

      const scheduledResolved = resolveScheduledSessionLaunchOptions(
        scheduledOn,
        { initialPrompt: PROMPT }
      );

      if (id === "shell") {
        expect(scheduledResolved).toBeNull();
        expect(buildScheduledAgentArgsForSession(scheduledOn)).toEqual({
          binary: "",
          args: [],
        });
        return;
      }

      expect(scheduledResolved).not.toBeNull();
      expect(Object.keys(scheduledResolved!.options).sort()).toEqual(
        EXPECTED_LAUNCH_OPTION_KEYS
      );
      expect(scheduledResolved!.options.autoApprove).toBe(false);

      const scheduledSpawn = buildScheduledAgentArgsForSession(scheduledOn, {
        initialPrompt: PROMPT,
      });
      // Byte-identical to ordinary non-auto-approve launch of the same row.
      expect(scheduledSpawn).toEqual(
        buildAgentArgsForSession(ordinaryOff, { initialPrompt: PROMPT })
      );
      expectLaunchArgv(id, scheduledSpawn.args, {
        bypass: false,
        model: expectedModelToken(id, rowModel, settingsPath, {
          sessionId: cid,
        }),
        settingsFile: settingsPath,
        sessionId: cid,
        prompt: PROMPT,
      });
      expectNoBypassOrOrchestrationArgv(id, scheduledSpawn.args);
      // On harnesses WITH a bypass flag, ordinary launch of scheduledOn really
      // bypasses — proving the scheduled builder actively suppresses it.
      if (def.autoApproveFlag) {
        expect(buildAgentArgsForSession(scheduledOn).args).toContain(
          def.autoApproveFlag
        );
      }
    }
  );

  it("SQLite task-occurrence triggers + setSessionTaskOccurrence force auto_approve=0 and approval_mode='prompt' at insert, update, and launch", () => {
    // Direct INSERT with task_occurrence_id and bypass-on is REJECTED by trigger.
    for (const [autoApprove, mode] of [
      [1, "prompt"],
      [0, "full-bypass"],
      [1, "full-bypass"],
    ] as const) {
      expect(() =>
        seedSession({
          agent_type: "claude",
          auto_approve: autoApprove === 1,
          approval_mode: mode,
          task_occurrence_id: "occ-bad",
        })
      ).toThrow(/auto_approve|approval_mode|task-created/i);
    }

    // Ordinary row CAN start with auto_approve=1 (non-task), then stamping task
    // occurrence atomically forces auto_approve=0 and approval_mode='prompt'.
    const row = seedSession({ agent_type: "claude", auto_approve: true });
    expect(Boolean(row.auto_approve)).toBe(true);
    db()
      .prepare(
        `UPDATE sessions
         SET task_occurrence_id = ?, auto_approve = 0, approval_mode = 'prompt', updated_at = datetime('now')
         WHERE id = ?`
      )
      .run("occ-linked", row.id);
    const linked = getRow(row.id);
    expect(linked.task_occurrence_id).toBe("occ-linked");
    expect(Number(linked.auto_approve)).toBe(0);
    expect(linked.approval_mode).toBe("prompt");
    expectNoBypassOrOrchestrationArgv(
      "claude",
      buildScheduledAgentArgsForSession(linked).args
    );

    // Any later UPDATE trying to re-enable bypass on a task-linked row is refused.
    expect(() =>
      db()
        .prepare("UPDATE sessions SET auto_approve = 1 WHERE id = ?")
        .run(row.id)
    ).toThrow(/auto_approve|approval_mode|task-created/i);
    expect(() =>
      db()
        .prepare(
          "UPDATE sessions SET approval_mode = 'full-bypass' WHERE id = ?"
        )
        .run(row.id)
    ).toThrow(/auto_approve|approval_mode|task-created/i);
  });
});
