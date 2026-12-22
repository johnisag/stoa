/**
 * lib/settings-file + lib/claude-settings — the per-session Claude Code
 * settings file (`claude --settings <file>`), and GET /api/claude-settings.
 *
 * Four things are locked here:
 *   (a) the NAME allowlist — a settings file is always a bare file name, so a
 *       chosen value can never address anything outside the Claude config dir;
 *   (b) the file itself — a plain file directly inside the real config dir,
 *       never a link, a folder, or a file that lives elsewhere (checked the
 *       same way when it is listed, typed, and replayed at a launch);
 *   (c) the list/preview route — it serves whatever name the browser asks for,
 *       so a traversal-shaped, foreign or missing name yields nothing;
 *   (d) the preview's secret masking — it reaches every authenticated browser,
 *       so a credential must never survive it (hidden by key name AND by value
 *       shape), while ordinary config (base URL, model names, token COUNTS)
 *       stays readable so the preview is useful as an example.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { homeDir, tmpDir } from "@/lib/platform";
import {
  DEFAULT_SETTINGS_FILE,
  isDefaultSettingsFile,
  isValidSettingsFileName,
} from "@/lib/settings-file";
import {
  claudeSettingsDir,
  listSettingsFiles,
  maskSettingsSecrets,
  readMaskedSettingsFile,
  resolveSettingsFile,
  settingsFileIsPresent,
} from "@/lib/claude-settings";
import { GET } from "@/app/api/claude-settings/route";

// Creating a FILE symlink needs a privilege Windows may not grant (CI, an
// ordinary shell); probe once so those cases skip there instead of failing.
const CAN_LINK_FILE = (() => {
  const probe = mkdtempSync(path.join(tmpDir(), "stoa-settings-probe-"));
  try {
    writeFileSync(path.join(probe, "target.json"), "{}");
    symlinkSync(
      path.join(probe, "target.json"),
      path.join(probe, "link.json"),
      "file"
    );
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

// A directory link: a junction on Windows (no privilege needed), a symlink elsewhere.
const DIR_LINK = process.platform === "win32" ? "junction" : "dir";

// Fake credentials shaped like the real ones (never a real key). The lines a
// realistic one sits on carry the secret scanner's own marker.
const KIMI_LIKE_KEY =
  "sk-FAKEfake0123456789fakeFAKE0123456789fakeFAKE0123456789abcdef";
const GLM_LIKE_KEY = "2e7c48a1b9d0f3e5a7c1b3d5f7e9a1c3.AbCdEf0123456789"; // gitleaks:allow
// The public example token from RFC 7515 (not a secret of anyone's).
const EXAMPLE_JWT =
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"; // gitleaks:allow

const KIMI_LIKE = {
  env: {
    ANTHROPIC_BASE_URL: "https://api.kimi.ai/coding/",
    ANTHROPIC_API_KEY: KIMI_LIKE_KEY,
    API_TIMEOUT_MS: "3000000",
    ANTHROPIC_MODEL: "k3.1-pro[1m]",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "kimi-for-coding-highspeed",
    ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: "Kimi K2.7 Code Highspeed 256K",
    ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES:
      "effort,xhigh_effort,max_effort,thinking",
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000",
    CLAUDE_CODE_SUBAGENT_MODEL: "glm-5.4[1m]",
  },
  permissions: { defaultMode: "bypassPermissions" },
  model: "opus",
};

/** The masked preview parsed back to objects, for field-level assertions. */
function masked(raw: string) {
  const out = maskSettingsSecrets(raw);
  if (out === null) throw new Error("expected maskable JSON");
  return JSON.parse(out);
}

describe("settings file name allowlist", () => {
  it("accepts bare .json names that mention settings or config, in every naming style", () => {
    for (const name of [
      // The four naming styles the rule has to keep working.
      "configs-kimi.json",
      "settings-kimi.json",
      "kimi-settings.json",
      "mysettings.v2.json",
      "settings.json",
      "configs.json",
      "Settings-GLM.JSON",
      "settings_alibaba.json",
      "kimi-config.v2.json",
      // Exactly at the 64-character bound.
      "config-" + "x".repeat(52) + ".json",
    ]) {
      expect(isValidSettingsFileName(name)).toBe(true);
    }
  });

  it("rejects anything that is not a bare settings file name", () => {
    const backslash = String.fromCharCode(92);
    const slash = ["..", "etc", "settings.json"].join("/");
    const winPath = ["..", "claude", "settings.json"].join(backslash);
    const winConfig = ["..", "claude", "configs-kimi.json"].join(backslash);
    for (const name of [
      "",
      "settings.json ",
      " settings.json",
      "../settings.json",
      "../configs-kimi.json",
      slash,
      winPath,
      winConfig,
      "/etc/settings.json",
      ["C:", "claude", "configs-kimi.json"].join(backslash),
      "sub/settings.json",
      ".settings.json",
      ".config.json",
      "-settings.json",
      "-config.json",
      // Other JSON stores are not settings files.
      "providers.json",
      "stats-cache.json",
      "kimi.json",
      "settings",
      "config.json.txt",
      "settings.json.txt",
      "settings.jsonx",
      "settings.json" + String.fromCharCode(0),
      "settings-" + "x".repeat(70) + ".json",
      // One character over the bound.
      "config-" + "x".repeat(53) + ".json",
    ]) {
      expect(isValidSettingsFileName(name)).toBe(false);
    }
  });

  it("knows the default: settings.json means no --settings flag", () => {
    expect(DEFAULT_SETTINGS_FILE).toBe("settings.json");
    expect(isDefaultSettingsFile("settings.json")).toBe(true);
    expect(isDefaultSettingsFile("  settings.json ")).toBe(true);
    expect(isDefaultSettingsFile("settings-kimi.json")).toBe(false);
    expect(isDefaultSettingsFile("")).toBe(false);
  });
});

describe("claudeSettingsDir", () => {
  it("defaults to ~/.claude (cross-platform, never process.env.HOME)", () => {
    expect(claudeSettingsDir({})).toBe(path.join(homeDir(), ".claude"));
  });

  it("honors CLAUDE_CONFIG_DIR when set", () => {
    expect(claudeSettingsDir({ CLAUDE_CONFIG_DIR: "/custom/dir" })).toBe(
      "/custom/dir"
    );
  });
});

describe("resolveSettingsFile / listSettingsFiles (temp config dir)", () => {
  let dir: string;
  const write = (name: string, content: string) =>
    writeFileSync(path.join(dir, name), content, "utf8");

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpDir(), "stoa-settings-"));
    write("settings.json", JSON.stringify(KIMI_LIKE));
    write("settings-glm.json", "{}");
    write("settings-kimi.json", "{}");
    // The other naming styles the rule accepts, each as a real file.
    write("configs-kimi.json", "{}");
    write("kimi-settings.json", "{}");
    write("mysettings.v2.json", "{}");
    write("_settings_original.json", "{}");
    write("stats-cache.json", "{}");
    write("providers.json", "{}");
    write("notes.txt", "secret");
    mkdirSync(path.join(dir, "settings-dir.json"));
    mkdirSync(path.join(dir, "configs-dir.json"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("resolves an existing settings file to its absolute path", () => {
    expect(resolveSettingsFile("settings-kimi.json", dir)).toBe(
      path.resolve(dir, "settings-kimi.json")
    );
    expect(resolveSettingsFile("configs-kimi.json", dir)).toBe(
      path.resolve(dir, "configs-kimi.json")
    );
  });

  it("yields null for a missing file, a foreign name, or a directory", () => {
    expect(resolveSettingsFile("settings-nope.json", dir)).toBeNull();
    expect(resolveSettingsFile("configs-nope.json", dir)).toBeNull();
    expect(resolveSettingsFile("../notes.txt", dir)).toBeNull();
    expect(resolveSettingsFile("stats-cache.json", dir)).toBeNull();
    expect(resolveSettingsFile("providers.json", dir)).toBeNull();
    expect(resolveSettingsFile("settings-dir.json", dir)).toBeNull();
    expect(resolveSettingsFile("configs-dir.json", dir)).toBeNull();
    expect(
      resolveSettingsFile("settings-kimi.json", path.join(dir, "nope"))
    ).toBeNull();
  });

  it("needs the on-disk spelling exactly, on every filesystem", () => {
    // `stat` ignores case on Windows/macOS; the name must still be the one on
    // disk, so Linux and the rest agree on what is accepted.
    expect(resolveSettingsFile("SETTINGS-KIMI.JSON", dir)).toBeNull();
    expect(resolveSettingsFile("CONFIGS-KIMI.JSON", dir)).toBeNull();
    expect(resolveSettingsFile("Settings.json", dir)).toBeNull();
  });

  it("lists every accepted naming style, the default first then alphabetically", () => {
    expect(listSettingsFiles(dir)).toEqual([
      "settings.json",
      "configs-kimi.json",
      "kimi-settings.json",
      "mysettings.v2.json",
      "settings-glm.json",
      "settings-kimi.json",
    ]);
  });

  it("lists nothing for a missing config dir", () => {
    expect(listSettingsFiles(path.join(dir, "nope"))).toEqual([]);
  });
});

describe("a settings file is a plain file inside the real config dir", () => {
  let dir: string;
  let outside: string;
  const PLAIN = ["configs-kimi.json", "settings-kimi.json"];

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpDir(), "stoa-settings-real-"));
    outside = mkdtempSync(path.join(tmpDir(), "stoa-settings-outside-"));
    writeFileSync(path.join(dir, "settings-kimi.json"), "{}");
    writeFileSync(path.join(dir, "configs-kimi.json"), "{}");
    writeFileSync(path.join(outside, "configs-outside.json"), "{}");
    writeFileSync(path.join(outside, "secret.txt"), "secret");
  });
  afterEach(() => {
    for (const root of [dir, outside]) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a junction (a directory link) that is named like a settings file", () => {
    symlinkSync(outside, path.join(dir, "configs-link.json"), DIR_LINK);

    expect(resolveSettingsFile("configs-link.json", dir)).toBeNull();
    expect(readMaskedSettingsFile("configs-link.json", dir)).toBeNull();
    expect(listSettingsFiles(dir)).toEqual(PLAIN);
  });

  describe.skipIf(!CAN_LINK_FILE)("where a file symlink can be created", () => {
    it("refuses a symlink to a file outside the config dir", () => {
      symlinkSync(
        path.join(outside, "configs-outside.json"),
        path.join(dir, "configs-outside.json"),
        "file"
      );

      expect(resolveSettingsFile("configs-outside.json", dir)).toBeNull();
      expect(readMaskedSettingsFile("configs-outside.json", dir)).toBeNull();
      expect(listSettingsFiles(dir)).toEqual(PLAIN);
    });

    it("refuses a symlink even when its target is a settings file inside the dir", () => {
      symlinkSync(
        path.join(dir, "settings-kimi.json"),
        path.join(dir, "settings-alias.json"),
        "file"
      );

      expect(resolveSettingsFile("settings-alias.json", dir)).toBeNull();
      expect(readMaskedSettingsFile("settings-alias.json", dir)).toBeNull();
      expect(listSettingsFiles(dir)).toEqual(PLAIN);
    });
  });

  it("accepts a config dir reached through a link, and only the files really in it", () => {
    const container = mkdtempSync(path.join(tmpDir(), "stoa-settings-alias-"));
    const alias = path.join(container, "claude");
    symlinkSync(dir, alias, DIR_LINK);
    try {
      const throughAlias = path.join(alias, "settings-kimi.json");
      expect(resolveSettingsFile("settings-kimi.json", alias)).toBe(
        throughAlias
      );
      expect(settingsFileIsPresent(throughAlias, alias)).toBe(true);
      expect(
        settingsFileIsPresent(path.join(dir, "settings-kimi.json"), alias)
      ).toBe(true);
      expect(
        settingsFileIsPresent(path.join(outside, "configs-outside.json"), alias)
      ).toBe(false);
    } finally {
      rmSync(container, { recursive: true, force: true });
    }
  });
});

describe("settingsFileIsPresent — a session's stored path, checked again at launch", () => {
  let dir: string;
  let other: string;
  const write = (name: string, content: string) =>
    writeFileSync(path.join(dir, name), content, "utf8");

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpDir(), "stoa-settings-stored-"));
    other = mkdtempSync(path.join(tmpDir(), "stoa-settings-other-"));
    write("settings-kimi.json", "{}");
    write("configs-kimi.json", "{}");
    write("providers.json", "{}");
    writeFileSync(path.join(other, "settings-other.json"), "{}");
  });
  afterEach(() => {
    for (const root of [dir, other]) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is true while the config dir lists that exact name as a plain file", () => {
    for (const name of ["settings-kimi.json", "configs-kimi.json"]) {
      expect(settingsFileIsPresent(path.join(dir, name), dir)).toBe(true);
    }
  });

  it("is false for a file outside the config dir, a relative path, or a name that is not a settings file", () => {
    expect(
      settingsFileIsPresent(path.join(other, "settings-other.json"), dir)
    ).toBe(false);
    expect(settingsFileIsPresent("settings-kimi.json", dir)).toBe(false);
    expect(settingsFileIsPresent(path.join(dir, "providers.json"), dir)).toBe(
      false
    );
  });

  it("is false once the file is gone, a folder, or spelled differently on disk", () => {
    expect(
      settingsFileIsPresent(path.join(dir, "settings-gone.json"), dir)
    ).toBe(false);
    mkdirSync(path.join(dir, "configs-folder.json"));
    expect(
      settingsFileIsPresent(path.join(dir, "configs-folder.json"), dir)
    ).toBe(false);
    expect(
      settingsFileIsPresent(path.join(dir, "SETTINGS-KIMI.JSON"), dir)
    ).toBe(false);
  });

  it("is false once the file is replaced by a link", () => {
    unlinkSync(path.join(dir, "configs-kimi.json"));
    symlinkSync(other, path.join(dir, "configs-kimi.json"), DIR_LINK);

    expect(
      settingsFileIsPresent(path.join(dir, "configs-kimi.json"), dir)
    ).toBe(false);
  });
});

describe("maskSettingsSecrets — what must be hidden", () => {
  it("replaces every API key in a real-world shaped file with XXX", () => {
    const out = maskSettingsSecrets(JSON.stringify(KIMI_LIKE))!;
    expect(out).not.toContain(KIMI_LIKE_KEY);
    expect(out).not.toContain("FAKE");
    expect(masked(JSON.stringify(KIMI_LIKE)).env.ANTHROPIC_API_KEY).toBe("XXX");
  });

  it("hides a value whose key names a secret, at any depth and in any case style", () => {
    const out = masked(
      JSON.stringify({
        apiKey: "short",
        authToken: "short",
        password: "short",
        OPENAI_API_KEY: "short",
        AWS_SECRET_ACCESS_KEY: "short",
        "x-api-key": "short",
        credential: "short",
        SUPABASE_DB_PASS: "short",
        SSH_PASSPHRASE: "short",
        GH_PAT: "short",
        mnemonic: "short",
        DB_PW: "short",
        userPin: "short",
        mcpServers: {
          github: {
            type: "http",
            url: "https://mcp.example.test",
            headers: { "X-Thing": "anything", Authorization: "short" },
          },
        },
        OAuth: { access_token: ["short-1", "short-2"] },
      })
    );
    expect(out).toEqual({
      apiKey: "XXX",
      authToken: "XXX",
      password: "XXX",
      OPENAI_API_KEY: "XXX",
      AWS_SECRET_ACCESS_KEY: "XXX",
      "x-api-key": "XXX",
      credential: "XXX",
      SUPABASE_DB_PASS: "XXX",
      SSH_PASSPHRASE: "XXX",
      GH_PAT: "XXX",
      mnemonic: "XXX",
      DB_PW: "XXX",
      userPin: "XXX",
      mcpServers: {
        github: {
          type: "http",
          url: "https://mcp.example.test",
          headers: "XXX",
        },
      },
      OAuth: { access_token: "XXX" },
    });
  });

  it("hides a credential by SHAPE even under an innocent key", () => {
    const out = masked(
      JSON.stringify({
        note: GLM_LIKE_KEY,
        other: KIMI_LIKE_KEY,
        jwt: EXAMPLE_JWT,
        blob: "a".repeat(45),
      })
    );
    expect(out).toEqual({ note: "XXX", other: "XXX", jwt: "XXX", blob: "XXX" });
  });

  it("hides a secret kept under a plural key, at any depth, but keeps a plain count", () => {
    const input = {
      apiKeys: ["short-key-1", 9_876],
      tokens: { kimi: "k3-short-token", glm: 7 },
      secrets: "s3cr3t",
      maxTokens: 1000,
      env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000" },
    };
    expect(masked(JSON.stringify(input))).toEqual({
      apiKeys: ["XXX", 9_876],
      tokens: { kimi: "XXX", glm: 7 },
      secrets: "XXX",
      maxTokens: 1000,
      env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000000" },
    });
  });

  it("hides a credential embedded in a longer string and keeps the rest", () => {
    const out = masked(
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              hooks: [
                {
                  command:
                    "curl -H 'x-api-key: sk-abcdefghijklmnop1234' https://example.test", // gitleaks:allow
                },
              ],
            },
          ],
        },
        line: "Authorization: Bearer QWxhZGRpbjpvcGVuIHNlc2FtZQ",
      })
    );
    expect(out.hooks.PreToolUse[0].hooks[0].command).toBe(
      "curl -H 'x-api-key: XXX' https://example.test"
    );
    expect(out.line).toBe("Authorization: XXX");
  });

  it("hides a credential inside a URL, a header or a command under an innocent key", () => {
    const out = masked(
      JSON.stringify({
        mcp: {
          url: "https://mcp.example.test/mcp?api_key=abc1234567890&mode=fast",
          other: "https://mcp.example.test/mcp?access_token=" + EXAMPLE_JWT,
          db: "postgres://app:s3cr3tpw@db.example.test/x",
          git: "https://ghp_shorttok123@github.com/org/repo.git",
        },
        glm: "Authorization: GLM " + GLM_LIKE_KEY,
        custom: "X-Api-Key: 9f8e7d6c5b4a39281706", // gitleaks:allow
        basic: "Authorization: Basic dXNlcjpwYXNz",
        prefix: "Bearer QWxhZGRpbjpvcGVuIHNlc2FtZQ",
        env: "ANTHROPIC_API_KEY=" + KIMI_LIKE_KEY + " claude -p hi",
        loose: "token is 9f8e7d6c5b4a39281706f5e4d3c2b1a0f9e8d7c6b5a4 here",
        bare: "use " + GLM_LIKE_KEY + " for glm",
        model:
          "ANTHROPIC_BEDROCK_MODEL=us.anthropic.claude-3-5-haiku-20241022-v1:0",
      })
    );
    expect(out).toEqual({
      mcp: {
        url: "https://mcp.example.test/mcp?api_key=XXX&mode=fast",
        other: "https://mcp.example.test/mcp?access_token=XXX",
        db: "postgres://app:XXX@db.example.test/x",
        git: "https://XXX@github.com/org/repo.git",
      },
      glm: "Authorization: XXX",
      custom: "X-Api-Key: XXX",
      basic: "Authorization: XXX",
      prefix: "XXX",
      env: "ANTHROPIC_API_KEY=XXX claude -p hi",
      loose: "token is XXX here",
      bare: "use XXX for glm",
      model:
        "ANTHROPIC_BEDROCK_MODEL=us.anthropic.claude-3-5-haiku-20241022-v1:0",
    });
  });

  it("hides a credential that is padded, used as a key, or too long to read", () => {
    expect(
      masked(JSON.stringify({ padded: "  " + GLM_LIKE_KEY + "  " })).padded
    ).toBe("XXX");
    const keysOf = (raw: string) =>
      Object.keys(masked(raw).entry as Record<string, unknown>);
    expect(keysOf(JSON.stringify({ entry: { [GLM_LIKE_KEY]: "a" } }))).toEqual([
      "XXX",
    ]);
    expect(
      keysOf(JSON.stringify({ entry: { ["sk-" + "k".repeat(12)]: "a" } }))
    ).toEqual(["XXX"]);
    expect(
      keysOf(
        JSON.stringify({
          entry: {
            ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES: "effort",
            "claude-3-5-haiku-20241022": { effort: "high" },
          },
        })
      )
    ).toEqual([
      "ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES",
      "claude-3-5-haiku-20241022",
    ]);
    // Longer than the scan bound: hidden whole, never pattern-scanned.
    expect(
      masked(JSON.stringify({ long: "word ".repeat(401).trim() })).long
    ).toBe("XXX");
  });

  it("masks below a deep nesting bound instead of recursing without limit", () => {
    let deep: Record<string, unknown> = { canary: KIMI_LIKE_KEY };
    for (let i = 0; i < 60; i++) deep = { nested: deep };
    const out = maskSettingsSecrets(JSON.stringify(deep));
    expect(typeof out).toBe("string");
    expect(out).not.toContain("FAKE");
  });

  it("returns null for anything but a JSON object (raw text is never echoed)", () => {
    expect(maskSettingsSecrets("not json")).toBeNull();
    expect(maskSettingsSecrets("[1, 2]")).toBeNull();
    expect(maskSettingsSecrets('"just a string"')).toBeNull();
    expect(maskSettingsSecrets("")).toBeNull();
  });
});

describe("maskSettingsSecrets — what must stay readable", () => {
  it("keeps the provider routing and model config of a real-world shaped file", () => {
    expect(masked(JSON.stringify(KIMI_LIKE))).toEqual({
      ...KIMI_LIKE,
      env: { ...KIMI_LIKE.env, ANTHROPIC_API_KEY: "XXX" },
    });
  });

  it("does not mistake look-alike keys for secrets", () => {
    const harmless = {
      maxTokens: 1000,
      tokens: [1, 2],
      tokenizer: "cl100k_base",
      keybindings: ["ctrl+c"],
      monkey: "banana",
      author: "someone",
      authorize: false,
      bypass: true,
      passenger: "x",
      pattern: "y",
      pinned: false,
      compass: "n",
      passthrough: "z",
      keyboard: "us",
    };
    expect(masked(JSON.stringify(harmless))).toEqual(harmless);
  });

  it("does not mistake model ids and ordinary values for opaque secrets", () => {
    const harmless = [
      "claude-sonnet-4-20250514",
      "us.anthropic.claude-3-5-haiku-20241022-v1:0",
      "https://api.z.ai/api/anthropic",
      "task-abcdefghijklmnop",
      "3000000",
      "effort,xhigh_effort,max_effort,thinking",
      // Secret-like words and logins that carry no credential.
      "https://auth.example.com:8443/v1",
      "https://accounts.example.test/oauth?client_id=app-12345678",
      "author: someone",
      "authorized=true",
      "git log --author=Jane",
      "ssh://git@github.com/org/repo",
      "node C:/app/keyboard-hook.mjs --tokenizer=v2 --mode=dev",
      "word ".repeat(400).trim(),
    ];
    const input = Object.fromEntries(
      harmless.map((value, i) => [`v${i}`, value])
    );
    expect(masked(JSON.stringify(input))).toEqual(input);
  });

  it("reads a file that starts with a UTF-8 BOM", () => {
    const bom = String.fromCharCode(0xfeff);
    expect(masked(bom + JSON.stringify(KIMI_LIKE)).env.ANTHROPIC_MODEL).toBe(
      "k3.1-pro[1m]"
    );
  });
});

describe("readMaskedSettingsFile", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpDir(), "stoa-settings-read-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("returns the masked JSON of an existing settings file", () => {
    writeFileSync(
      path.join(dir, "settings-kimi.json"),
      JSON.stringify(KIMI_LIKE)
    );
    const out = readMaskedSettingsFile("settings-kimi.json", dir)!;
    expect(out).toContain('"ANTHROPIC_API_KEY": "XXX"');
    expect(out).not.toContain("FAKE");
  });

  it("returns the masked JSON of a config-named file too", () => {
    writeFileSync(
      path.join(dir, "configs-kimi.json"),
      JSON.stringify(KIMI_LIKE)
    );
    const out = readMaskedSettingsFile("configs-kimi.json", dir)!;
    expect(out).toContain('"ANTHROPIC_API_KEY": "XXX"');
    expect(out).not.toContain("FAKE");
  });

  it("returns null for a missing, foreign, non-JSON or oversized file", () => {
    writeFileSync(path.join(dir, "settings-broken.json"), "{ not json");
    writeFileSync(
      path.join(dir, "settings-huge.json"),
      JSON.stringify({ pad: "x".repeat(300 * 1024) })
    );
    writeFileSync(path.join(dir, "notes.json"), "{}");
    writeFileSync(path.join(dir, "providers.json"), "{}");
    expect(readMaskedSettingsFile("settings-nope.json", dir)).toBeNull();
    expect(readMaskedSettingsFile("notes.json", dir)).toBeNull();
    expect(readMaskedSettingsFile("providers.json", dir)).toBeNull();
    expect(readMaskedSettingsFile("../notes.json", dir)).toBeNull();
    expect(readMaskedSettingsFile("settings-broken.json", dir)).toBeNull();
    expect(readMaskedSettingsFile("settings-huge.json", dir)).toBeNull();
  });
});

describe("GET /api/claude-settings", () => {
  let dir: string;
  const originalDir = process.env.CLAUDE_CONFIG_DIR;
  const get = (query = "") =>
    GET(new NextRequest(`http://localhost/api/claude-settings${query}`));

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpDir(), "stoa-settings-route-"));
    process.env.CLAUDE_CONFIG_DIR = dir;
    writeFileSync(
      path.join(dir, "settings-kimi.json"),
      JSON.stringify(KIMI_LIKE)
    );
    writeFileSync(
      path.join(dir, "configs-kimi.json"),
      JSON.stringify(KIMI_LIKE)
    );
    writeFileSync(path.join(dir, "kimi-settings.json"), "{}");
    writeFileSync(path.join(dir, "mysettings.v2.json"), "{}");
    writeFileSync(path.join(dir, "settings.json"), '{"theme":"dark"}');
    writeFileSync(path.join(dir, "notes.json"), '{"private":true}');
    writeFileSync(path.join(dir, "providers.json"), '{"private":true}');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  afterAll(() => {
    if (originalDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalDir;
  });

  it("lists the settings files, every accepted naming style, default first", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const { files } = await res.json();
    // Spelled out one by one: a short or empty listing must not slip through.
    for (const name of [
      "settings.json",
      "configs-kimi.json",
      "settings-kimi.json",
      "kimi-settings.json",
      "mysettings.v2.json",
    ]) {
      expect(files).toContain(name);
    }
    expect(files).toEqual([
      "settings.json",
      "configs-kimi.json",
      "kimi-settings.json",
      "mysettings.v2.json",
      "settings-kimi.json",
    ]);
  });

  it("previews a settings file with its secrets replaced by XXX", async () => {
    const res = await get("?file=settings-kimi.json");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.name).toBe("settings-kimi.json");
    expect(data.content).toContain('"ANTHROPIC_API_KEY": "XXX"');
    expect(data.content).toContain(
      '"ANTHROPIC_BASE_URL": "https://api.kimi.ai/coding/"'
    );
    expect(data.content).not.toContain("FAKE");
  });

  it("previews a config-named file the same way", async () => {
    const res = await get("?file=configs-kimi.json");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.name).toBe("configs-kimi.json");
    expect(data.content).toContain('"ANTHROPIC_API_KEY": "XXX"');
    expect(data.content).not.toContain("FAKE");
  });

  it("answers 404 for a traversal-shaped, foreign or missing name", async () => {
    for (const query of [
      "?file=notes.json",
      "?file=providers.json",
      "?file=.settings.json",
      "?file=..%2Fnotes.json",
      "?file=settings-nope.json",
      "?file=",
    ]) {
      const res = await get(query);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("private");
    }
  });

  it("answers 404 for a name that is a junction, and never lists it", async () => {
    const outside = mkdtempSync(path.join(tmpDir(), "stoa-settings-target-"));
    writeFileSync(path.join(outside, "secret.json"), '{"private":true}');
    symlinkSync(outside, path.join(dir, "configs-link.json"), DIR_LINK);
    try {
      const res = await get("?file=configs-link.json");
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("private");
      expect(await (await get()).json()).toEqual({
        files: [
          "settings.json",
          "configs-kimi.json",
          "kimi-settings.json",
          "mysettings.v2.json",
          "settings-kimi.json",
        ],
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(!CAN_LINK_FILE)(
    "answers 404 for a symlink to another JSON file, and never lists it",
    async () => {
      symlinkSync(
        path.join(dir, "notes.json"),
        path.join(dir, "settings-link.json"),
        "file"
      );

      const res = await get("?file=settings-link.json");
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("private");
      const { files } = await (await get()).json();
      expect(files).not.toContain("settings-link.json");
      expect(files).toContain("settings-kimi.json");
    }
  );
});
