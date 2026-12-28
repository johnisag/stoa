import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      // The existing terminal workspace intentionally uses imperative xterm,
      // viewport, and subscription synchronization. Keep hook correctness rules,
      // but do not require a React Compiler rewrite of those working seams.
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/static-components": "off",
      "react-hooks/preserve-manual-memoization": "off",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    files: ["test/**/*.ts", "test/**/*.tsx"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    files: ["e2e/**/*.ts", "lib/session-backend/index.ts"],
    // Playwright fixtures and the PTY-host environment probe are not React hooks.
    rules: { "react-hooks/rules-of-hooks": "off" },
  },
  {
    files: [
      "components/Projects/ProjectsSection.tsx",
      "components/views/SearchView/SearchView.tsx",
    ],
    rules: { "react-hooks/immutability": "off" },
  },
  {
    files: ["components/SessionCard.tsx"],
    // Relative-time labels intentionally read the clock during timed renders.
    rules: { "react-hooks/purity": "off" },
  },
  globalIgnores([
    ".next/**",
    "node_modules/**",
    "coverage/**",
    "playwright-report/**",
    "test-results/**",
    "next-env.d.ts",
    // Vendored kb-kit runtime is refreshed from upstream, not edited locally.
    "tools/kb/**",
  ]),
]);
