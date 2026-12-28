import type { NextConfig } from "next";
import { resolve } from "path";
import { withSerwist } from "@serwist/turbopack";

const nextConfig: NextConfig = {
  // Playwright redirects this into a unique ignored per-run directory so its
  // dev server never contends for the developer checkout's `.next` lock.
  distDir: process.env.STOA_DIST_DIR || ".next",
  devIndicators: false,
  experimental: {
    // Next 16.4's persistent Turbopack build cache rebuilt a changed
    // app/globals.css from a stale cached copy (old tokens, no status-*
    // utilities), and `stoa update` builds over the old cache. Builds start clean.
    turbopackFileSystemCacheForBuild: false,
  },
  // Keep packages that ship native binaries out of the bundle so Turbopack
  // doesn't try to trace/bundle their executables (e.g. ripgrep's rg.exe).
  // better-sqlite3 ships prebuilds on Mac/Linux (prebuilds/darwin-*/, linux-*/);
  // Turbopack's hashed copy in .next/node_modules only includes build/Release
  // which doesn't exist there → native addon fails to load → DB 500 on fresh
  // Mac/Linux installs. Externalizing makes it resolve from node_modules instead.
  serverExternalPackages: ["@vscode/ripgrep", "node-pty", "better-sqlite3"],
  turbopack: {
    root: resolve(import.meta.dirname),
  },
  // Browsers request /favicon.ico unconditionally before they parse the HTML
  // <link rel="icon"> tag. Redirect to the SVG so the tab icon resolves.
  async redirects() {
    return [
      {
        source: "/favicon.ico",
        destination: "/icon.svg",
        permanent: false,
      },
    ];
  },
};

export default withSerwist(nextConfig);
