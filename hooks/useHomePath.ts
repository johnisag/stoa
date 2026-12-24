"use client";

import { useState, useEffect, useCallback } from "react";

let cachedHomePath: string | null = null;

// Convert an absolute path back to "~"-relative form when it is the home
// directory itself or strictly inside it. The boundary check (path === home,
// or path starts with home + separator) prevents sibling prefixes like
// "/home/johnson" from being mangled to "~son" when home is "/home/john".
// Client-safe: separator is derived from the home path, not lib/platform.
export function toTildePath(path: string, homePath: string | null): string {
  if (!homePath) return path;
  // Trailing separators on home would defeat the boundary test; strip them.
  const home = homePath.replace(/[\\/]+$/, "");
  if (path === home) return "~";
  const sep = home.includes("\\") ? "\\" : "/";
  if (path.startsWith(home + sep)) {
    return "~" + path.slice(home.length);
  }
  return path;
}

export function useHomePath() {
  const [homePath, setHomePath] = useState<string | null>(cachedHomePath);

  useEffect(() => {
    if (cachedHomePath) return;
    fetch("/api/sessions")
      .then((res) => res.json())
      .then((data) => {
        if (data.homeDir) {
          cachedHomePath = data.homeDir;
          setHomePath(data.homeDir);
        }
      })
      .catch(() => {});
  }, []);

  const toTilde = useCallback(
    (p: string) => toTildePath(p, homePath),
    [homePath]
  );

  return { homePath, toTildePath: toTilde };
}
