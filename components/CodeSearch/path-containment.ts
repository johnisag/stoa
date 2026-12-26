/**
 * Pure client-side path containment helpers (no Node builtins).
 *
 * Server routes re-verify every path with realpath sandboxing; these helpers
 * make sure SearchView/CodeSearchResults never even send a preview or open
 * callback for a path outside the selected search root (e.g. `../escape`, an
 * absolute path outside the root, or a `workspace` vs `workspace-sibling`
 * prefix lookalike).
 */

export function isWindowsLikePath(p: string): boolean {
  return p.includes("\\") || /^[A-Za-z]:[\\/]/.test(p) || /^[A-Za-z]:$/.test(p);
}

interface NormalizedPath {
  /** Forward-slash separated segments after the root prefix. */
  segments: string[];
  /** Root prefix: "/", "//" (UNC), "C:/", or "" for relative. */
  prefix: string;
  winLike: boolean;
}

function normalizeForCompare(input: string): NormalizedPath | null {
  if (!input || input.includes("\0")) return null;
  const winLike = isWindowsLikePath(input);
  const fwd = input.replace(/\\/g, "/");

  let prefix = "";
  let rest = fwd;
  const drive = /^([A-Za-z]:)(\/|$)/.exec(fwd);
  if (drive) {
    prefix = `${drive[1].toUpperCase()}:/`;
    rest = fwd.slice(drive[0].length);
  } else if (fwd.startsWith("//")) {
    prefix = "//";
    rest = fwd.slice(2);
  } else if (fwd.startsWith("/")) {
    prefix = "/";
    rest = fwd.slice(1);
  }

  const segments: string[] = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (segments.length === 0) return null; // escapes filesystem root
      segments.pop();
      continue;
    }
    segments.push(seg);
  }

  return { segments, prefix, winLike };
}

function formatNormalized(n: NormalizedPath, winSep: boolean): string {
  const sep = winSep ? "\\" : "/";
  const body = n.segments.join(sep);
  if (n.prefix === "//") return `\\\\${body.replace(/\//g, "\\")}`;
  if (n.prefix === "/") return `/${body}`;
  if (n.prefix.endsWith(":/")) {
    return winSep ? `${n.prefix.slice(0, 2)}\\${body}` : `${n.prefix}${body}`;
  }
  return body;
}

/** True when `candidate` is `root` itself or lives inside it by path segment. */
export function isPathWithinRoot(candidate: string, root: string): boolean {
  const c = normalizeForCompare(candidate);
  const r = normalizeForCompare(root);
  if (!c || !r) return false;
  if (!r.prefix && r.segments.length === 0) return false;

  const caseInsensitive = c.winLike || r.winLike;
  const cPrefix = caseInsensitive ? c.prefix.toLowerCase() : c.prefix;
  const rPrefix = caseInsensitive ? r.prefix.toLowerCase() : r.prefix;
  if (cPrefix !== rPrefix) return false;
  if (c.segments.length < r.segments.length) return false;

  for (let i = 0; i < r.segments.length; i++) {
    const cs = caseInsensitive ? c.segments[i].toLowerCase() : c.segments[i];
    const rs = caseInsensitive ? r.segments[i].toLowerCase() : r.segments[i];
    if (cs !== rs) return false;
  }
  return true;
}

/**
 * Resolve a search-result `file` (relative to `root`, or an absolute path) into
 * a verified absolute path inside `root`. Returns null on traversal or an
 * outside/sibling-prefix escape.
 */
export function resolveWithinRoot(
  root: string,
  relOrAbs: string
): string | null {
  const r = normalizeForCompare(root);
  if (!r || !r.prefix) return null;
  const n = normalizeForCompare(relOrAbs);
  if (!n) return null;

  let candidate: NormalizedPath;
  if (n.prefix) {
    candidate = n; // absolute input — must still land inside root
  } else {
    // Relative input: resolve `..` against root's segment stack rather than
    // against the filesystem root (normalizeForCompare pops to fs root).
    const segments = [...r.segments];
    const winLike = r.winLike || n.winLike;
    for (const rawSeg of relOrAbs.replace(/\\/g, "/").split("/")) {
      const seg = rawSeg;
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (segments.length <= r.segments.length) return null;
        segments.pop();
        continue;
      }
      segments.push(seg);
    }
    candidate = { segments, prefix: r.prefix, winLike };
  }

  if (
    !isPathWithinRoot(
      formatNormalized(candidate, candidate.winLike),
      formatNormalized(r, r.winLike)
    )
  ) {
    return null;
  }
  const winSep = r.winLike;
  return formatNormalized(candidate, winSep);
}
