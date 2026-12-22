/**
 * The Workflows view is visual-only: templates, examples, prewired snippets and
 * the Custom JSON tab are gone. Locks it — the modules stay deleted, product
 * code neither imports nor references them, and the view offers exactly Build
 * and Runs.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

const REMOVED_FILES = [
  "lib/pipeline/templates.ts",
  "lib/pipeline/examples.ts",
  "lib/pipeline/snippets.ts",
  "components/views/WorkflowsView/TemplatePicker.tsx",
  "components/views/WorkflowsView/ParamForm.tsx",
  "components/views/WorkflowsView/ExamplesTab.tsx",
  "components/views/WorkflowsView/CustomSpecForm.tsx",
  "components/views/WorkflowsView/SnippetsPanel.tsx",
];

// Product code only: tests may name a removed thing to assert it is gone.
const PRODUCT_ROOTS = [
  "app",
  "components",
  "contexts",
  "data",
  "hooks",
  "lib",
  "mcp",
  "server.ts",
];

const REMOVED_REFERENCES: RegExp[] = [
  /pipeline\/(templates|examples|snippets)/,
  /\bPIPELINE_TEMPLATES\b/,
  /\bgetPipelineTemplate\b/,
  /\bWORKFLOW_EXAMPLES\b/,
  /\bWORKFLOW_SNIPPETS\b/,
  /\baddPresetStep\b/,
  /\bEXAMPLE_DOC\b/,
  /\bEXAMPLE_SPEC\b/,
  /\bonDropSnippet\b/,
  /\bhandleSnippet(Select|Drop)\b/,
  /\bpickedTemplate\b/,
  /from "\.\/(TemplatePicker|ParamForm|ExamplesTab|CustomSpecForm|SnippetsPanel)"/,
];

function productSources(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const root of PRODUCT_ROOTS) {
    const abs = join(process.cwd(), root);
    if (!existsSync(abs)) continue;
    const entries = statSync(abs).isDirectory()
      ? readdirSync(abs, { recursive: true }).map(String)
      : [""];
    for (const entry of entries) {
      if (!/\.tsx?$/.test(entry)) continue;
      const file = join(abs, entry);
      out.push({ file: join(root, entry), text: readFileSync(file, "utf8") });
    }
  }
  return out;
}

describe("legacy workflow authoring is removed", () => {
  it("the template, example, snippet and Custom-tab modules do not exist", () => {
    for (const file of REMOVED_FILES) {
      expect(existsSync(join(process.cwd(), file)), file).toBe(false);
    }
  });

  it("no product code imports or references them", () => {
    const sources = productSources();
    // The scan itself must have read the tree, or an empty listing passes vacuously.
    expect(sources.length).toBeGreaterThan(100);
    const offenders = sources
      .filter(({ text }) => REMOVED_REFERENCES.some((re) => re.test(text)))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it("the Workflows view offers exactly Build and Runs", () => {
    const view = readFileSync(
      join(process.cwd(), "components", "views", "WorkflowsView", "index.tsx"),
      "utf8"
    ).replace(/\s+/g, "");
    expect(view).toContain('{key:"build",label:"Build"},');
    expect(view).toContain('{key:"runs",label:"Runs",count:active}');
    expect(view).not.toMatch(/Templates|Examples|Custom|Snippet/);
  });
});
