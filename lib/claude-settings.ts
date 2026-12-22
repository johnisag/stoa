/**
 * Server side of the per-session settings file: where the files live, which
 * ones exist, and a secret-masked preview for the New Session dialog.
 *
 * The preview is the ONLY place Stoa shows a settings file's contents, and it
 * reaches every authenticated browser (remote and read-only observers too) —
 * so it must never carry a credential: only parsed JSON is returned, and every
 * value that is, or looks like, a secret becomes "XXX".
 */

import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "fs";
import path from "path";
import { homeDir } from "./platform";
import {
  DEFAULT_SETTINGS_FILE,
  isValidSettingsFileName,
} from "./settings-file";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_DEPTH = 32;
const MASK = "XXX";

/** Claude Code's user-level config dir: $CLAUDE_CONFIG_DIR, else ~/.claude. */
export function claudeSettingsDir(
  env: Record<string, string | undefined> = process.env
): string {
  return env.CLAUDE_CONFIG_DIR || path.join(homeDir(), ".claude");
}

/**
 * True when `file` is a plain settings file directly inside `dir`: a regular
 * file that is not a symlink or junction (`lstat`, never the link-following
 * `stat`), and whose real location is still the real `dir`.
 */
function isPlainFileIn(file: string, dir: string): boolean {
  try {
    return (
      lstatSync(file).isFile() &&
      path.dirname(realpathSync.native(file)) === realpathSync.native(dir)
    );
  } catch {
    return false;
  }
}

/**
 * True when `file` is a settings file a session may still launch with: the
 * config dir lists that exact name again, and it is the same real file (never
 * a link, a folder, or a file outside the config dir). Claude Code exits at
 * once on a missing `--settings` file, so a launch checks this first and can
 * say what is wrong.
 */
export function settingsFileIsPresent(
  file: string,
  dir: string = claudeSettingsDir()
): boolean {
  if (!path.isAbsolute(file)) return false;
  const listed = resolveSettingsFile(path.basename(file), dir);
  if (!listed) return false;
  try {
    return realpathSync.native(file) === realpathSync.native(listed);
  } catch {
    return false;
  }
}

/**
 * Absolute path of an existing settings file inside `dir`, or null when the
 * name is not a valid settings file name or no plain file is there.
 */
export function resolveSettingsFile(
  name: string,
  dir: string = claudeSettingsDir()
): string | null {
  if (!isValidSettingsFileName(name)) return null;
  // The folder entry must match the name exactly: on a case-insensitive
  // filesystem `stat` alone would also take SETTINGS-KIMI.JSON, which a
  // case-sensitive one rejects.
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const file = path.resolve(dir, name);
  return entries.includes(name) && isPlainFileIn(file, dir) ? file : null;
}

/**
 * Settings files in `dir` — exactly the names `resolveSettingsFile` accepts
 * (so a listed file is always selectable): the default first, then A to Z.
 */
export function listSettingsFiles(dir: string = claudeSettingsDir()): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => resolveSettingsFile(name, dir) !== null)
    .sort(
      (a, b) =>
        Number(b === DEFAULT_SETTINGS_FILE) -
          Number(a === DEFAULT_SETTINGS_FILE) || (a < b ? -1 : a > b ? 1 : 0)
    );
}

// Key words that mark a value as a secret once the key is split into words
// (camelCase and separators): ANTHROPIC_API_KEY, authToken, password, headers.
const SECRET_WORDS = new Set([
  "APIKEY",
  "AUTH",
  "AUTHORIZATION",
  "BEARER",
  "COOKIE",
  "CREDENTIAL",
  "CREDENTIALS",
  "HEADER",
  "HEADERS",
  "KEY",
  "MNEMONIC",
  "PASS",
  "PASSPHRASE",
  "PASSWD",
  "PASSWORD",
  "PAT",
  "PIN",
  "PWD",
  "PW",
  "SECRET",
  "TOKEN",
  "WEBHOOK",
]);

// Plural forms a secret is kept under (`apiKeys`, `tokens`). They also name
// plain counts (`maxTokens`, `CLAUDE_CODE_MAX_CONTEXT_TOKENS`), so a number is
// left alone and only a real string is hidden.
const SECRET_LIST_WORDS = new Set([
  "KEYS",
  "TOKENS",
  "SECRETS",
  "PASSWORDS",
  "PASSPHRASES",
]);

function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .split(/[^A-Z0-9]+/);
}

function isSecretKey(key: string): boolean {
  return keyWords(key).some((word) => SECRET_WORDS.has(word));
}

function isSecretListKey(key: string): boolean {
  return keyWords(key).some((word) => SECRET_LIST_WORDS.has(word));
}

const PLAIN_NUMBER_RE = /^[0-9]+$/;

// A credential used AS a key (a token naming an entry). Setting names are long
// too, so this also asks for a digit and a lower-case letter.
const CREDENTIAL_KEY_RE =
  /^(?:sk-|eyJ)|^(?=.*[0-9])(?=.*[a-z])[A-Za-z0-9._-]{32,}$/;

// A whole string that is a credential by SHAPE: a JWT, or a long unbroken run
// of key characters (API keys are 32+ chars of [A-Za-z0-9._-]).
const JWT_RE = /^eyJ[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+$/;
const OPAQUE_RE = /^[A-Za-z0-9._-]{32,}$/;

// A credential sitting INSIDE a longer string (an MCP URL, a header line, a
// hook command). The first three keep what names the secret — `api_key=`,
// `Authorization:`, `scheme://user:` — and hide only its value (an
// authorization header whole, whatever its scheme); the rest hide a credential
// by shape wherever it sits. What an https URL carries before an `@` without a
// colon is a token, never a login.
const AUTH_VALUE_RE =
  /([A-Za-z0-9_.-]*auth(?:orization)?(?![a-z0-9])["']?\s*[:=]["']?\s*)[^"']*/gi;
const SECRET_ASSIGNMENT_RE =
  /([A-Za-z0-9_.-]*(?:key|token|secret|passw(?:or)?d|sig|credential)[A-Za-z0-9_-]*["']?\s*[:=]["']?\s*)[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_LOGIN_RE = /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)[^@\s/]+@/g;
const URL_TOKEN_RE = /(https?:\/\/)[^@\s/:]+@/g;
const EMBEDDED_SECRET_RE =
  /(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{8,}|(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,})|eyJ[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+/g;
const OPAQUE_RUN_RE = /[A-Za-z0-9._-]{32,}/g;
const HEX_RE = /^[0-9a-f]+$/i;

// A long run inside a string is a credential when it is mixed-case with a
// digit, or plain hex — an API key's shape. A dotted lower-case model id
// (`us.anthropic.claude-3-5-haiku-20241022-v1`) and a SHOUTING_CASE name are
// neither.
function isCredentialRun(run: string): boolean {
  const digit = /[0-9]/.test(run);
  return (
    (digit && /[a-z]/.test(run) && /[A-Z]/.test(run)) ||
    (digit && HEX_RE.test(run))
  );
}

// A longer string is hidden whole instead of read, so the pattern scans above
// stay bounded on a hostile file.
const MAX_VALUE_CHARS = 2000;

function isOpaqueSecret(value: string): boolean {
  if (!OPAQUE_RE.test(value)) return false;
  return value.length >= 40 || (/[0-9]/.test(value) && /[A-Za-z]/.test(value));
}

function maskString(value: string): string {
  const text = value.trim();
  if (text.length > MAX_VALUE_CHARS) return MASK;
  if (isOpaqueSecret(text) || JWT_RE.test(text)) return MASK;
  return value
    .replace(AUTH_VALUE_RE, `$1${MASK}`)
    .replace(SECRET_ASSIGNMENT_RE, `$1${MASK}`)
    .replace(URL_LOGIN_RE, `$1${MASK}@`)
    .replace(URL_TOKEN_RE, `$1${MASK}@`)
    .replace(EMBEDDED_SECRET_RE, MASK)
    .replace(OPAQUE_RUN_RE, (run) => (isCredentialRun(run) ? MASK : run));
}

/** `secretList`: inside a subtree named by a plural (see SECRET_LIST_WORDS). */
function maskValue(value: unknown, depth: number, secretList = false): unknown {
  if (depth > MAX_DEPTH) return MASK;
  if (typeof value === "string") {
    return secretList && !PLAIN_NUMBER_RE.test(value)
      ? MASK
      : maskString(value);
  }
  if (Array.isArray(value))
    return value.map((item) => maskValue(item, depth + 1, secretList));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      CREDENTIAL_KEY_RE.test(key) ? MASK : key,
      isSecretKey(key)
        ? MASK
        : maskValue(child, depth + 1, secretList || isSecretListKey(key)),
    ])
  );
}

/**
 * The file's contents as pretty-printed JSON with secrets replaced by "XXX",
 * or null when it is not a JSON object: a broken or foreign file is never
 * echoed, because its raw text has not been masked.
 */
export function maskSettingsSecrets(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  try {
    return JSON.stringify(maskValue(parsed, 0), null, 2);
  } catch {
    return null;
  }
}

/** `maskSettingsSecrets` of an existing settings file in `dir`, else null. */
export function readMaskedSettingsFile(
  name: string,
  dir: string = claudeSettingsDir()
): string | null {
  const file = resolveSettingsFile(name, dir);
  if (!file) return null;
  try {
    return statSync(file).size > MAX_FILE_BYTES
      ? null
      : maskSettingsSecrets(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
