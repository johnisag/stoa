export const SIX_DESTINATIONS = [
  "Sessions",
  "Projects",
  "Tasks",
  "Search",
  "Files",
  "Git",
] as const;

/** Retired fleet/workspace destinations that must not appear in primary nav. */
export const EXCLUDED_DESTINATIONS = [
  "Workflows",
  "Runs",
  "Insight",
  "Dispatch",
  "Verdict Inbox",
  "Fleet Management",
  "Live Wall",
  "Agent Monitor",
  "Activity",
  "Notes",
  "Commands",
  "Sharing",
  "Analytics",
  "Fleet Board",
] as const;

export const PANE_STATE_KEY = "stoa-pane-state";
