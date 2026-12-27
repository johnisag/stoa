export const SIX_DESTINATIONS = [
  "Sessions",
  "Projects",
  "Tasks",
  "Search",
  "Files",
  "Git",
] as const;

/**
 * Retired fleet/workspace destinations that must not appear in primary nav.
 * Swept with exact accessible names, so every spelling the product used needs its
 * own entry — a bare "Fleet" never matched "Fleet Management".
 */
export const EXCLUDED_DESTINATIONS = [
  "Workflows",
  "Workflow",
  "DAGs",
  "Pipelines",
  "Runs",
  "Insight",
  "Dispatch",
  "Verdicts",
  "Verdict",
  "Verdict Inbox",
  "Fleet",
  "Fleet Management",
  "Fleet Board",
  "Live Wall",
  "Agent Monitor",
  "Activity",
  "Notes",
  "Commands",
  "Custom Commands",
  "Sharing",
  "Tunnel",
  "Tunneling",
  "Usage",
  "Spend",
  "Cost",
  "Worktrees",
  "MCP",
  "Analytics",
] as const;

export const PANE_STATE_KEY = "stoa-pane-state";
