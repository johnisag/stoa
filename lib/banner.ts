// Stoa session initialization
// Writes an init script that shows the banner, configures tmux, then runs the agent

import * as fs from "fs";
import * as path from "path";
import { tmpDir } from "./platform";
import { shellEscape } from "./api-security";
import type { AgentSpawn } from "./providers";

/**
 * Generate the bash init script that shows the Stoa banner, configures the tmux
 * status bar, then execs the agent.
 *
 * SINGLE SOURCE OF TRUTH for the session banner. The tmux launch route
 * (app/api/sessions/[id]/launch) wraps agent spawns with wrapWithBanner, so
 * launched tmux sessions all use this art. Keep the art here only.
 *
 * `spawn` is clean argv (no shell quoting). Each token is POSIX-escaped with
 * shellEscape (single quotes, embedded single quotes as `'"'"'`), so spaces,
 * quotes, `$`, backticks, or TOML `=` in a value cannot inject shell code.
 */
export function generateInitScript(spawn: AgentSpawn): string {
  const execLine = `exec ${[spawn.binary, ...spawn.args].map(shellEscape).join(" ")}`;

  return `#!/bin/bash
# Stoa Session Init Script
# Auto-generated - do not edit manually

# Delete this script and its private directory before doing anything else: the
# body carries the launch argv, including the session's initial prompt. bash
# keeps reading from the already-open inode, so unlinking is safe.
rm -f -- "$0"
rmdir "$(dirname "$0")" 2>/dev/null || true

# ANSI Colors (purple theme)
C_RESET=$'\\033[0m'
C_PURPLE=$'\\033[38;5;141m'
C_PURPLE2=$'\\033[38;5;177m'
C_PINK=$'\\033[38;5;213m'
C_MUTED=$'\\033[38;5;245m'

# Configure tmux status bar
tmux set-option status-style 'bg=#1e1e2e,fg=#cdd6f4' 2>/dev/null
tmux set-option status-left '#[fg=#cba6f7,bold] Stoa #[fg=#6c7086]| ' 2>/dev/null
tmux set-option status-left-length 20 2>/dev/null
tmux set-option status-right '#[fg=#6c7086]| #[fg=#89b4fa]#S #[fg=#6c7086]| #[fg=#a6adc8]%H:%M ' 2>/dev/null
tmux set-option status-right-length 40 2>/dev/null
tmux set-option status-position bottom 2>/dev/null

# Clear and show banner
clear

# Banner — "Stoa" (figlet standard). The art is passed as a single-quoted %s arg
# so backslashes / backticks stay literal and don't get reinterpreted by bash.
printf "\\n"
printf '%s%s%s\\n' "\${C_PURPLE}" '      ____  _' "\${C_RESET}"
printf '%s%s%s\\n' "\${C_PURPLE}" '     / ___|| |_ ___   __ _' "\${C_RESET}"
printf '%s%s%s\\n' "\${C_PURPLE2}" '     \\___ \\| __/ _ \\ / _\` |' "\${C_RESET}"
printf '%s%s%s\\n' "\${C_PURPLE2}" '      ___) | || (_) | (_| |' "\${C_RESET}"
printf '%s%s%s\\n' "\${C_PINK}" '     |____/ \\__\\___/ \\__,_|' "\${C_RESET}"
printf "\\n"
printf "\${C_MUTED}         AI Coding Session Manager\${C_RESET}\\n"
printf "\\n"

# Brief pause to show banner
sleep 0.8

# Ensure ~/.local/bin is in PATH (where claude is installed)
export PATH="$HOME/.local/bin:$PATH"

# If running as root, set IS_SANDBOX=1 so Claude Code allows --dangerously-skip-permissions
if [ "$(id -u)" = "0" ]; then
  export IS_SANDBOX=1
fi

${execLine}
`;
}

/**
 * Write the init script to a private temp file. Returns its path and the command
 * that runs it (`bash <path>`).
 *
 * The script embeds the launch argv — including the session's initial prompt —
 * so it must not be world-readable in a shared tmp directory, and its name must
 * not be guessable. A `Date.now()` name gave both problems: two launches in the
 * same millisecond wrote the SAME path (one session exec'ing another's argv),
 * and a local process could pre-create the next name as a symlink to redirect
 * the write. mkdtempSync gives an unpredictable 0700 directory; the script is
 * 0600 inside it and removes itself once bash starts.
 */
export function writeInitScript(spawn: AgentSpawn): {
  scriptPath: string;
  command: string;
} {
  const scriptContent = generateInitScript(spawn);
  const dir = fs.mkdtempSync(path.join(tmpDir(), "stoa-init-"));
  const scriptPath = path.join(dir, "init.sh");
  fs.writeFileSync(scriptPath, scriptContent, { mode: 0o600 });
  return { scriptPath, command: `bash ${scriptPath}` };
}

/**
 * Write the init script and return just the command to run it.
 */
export function wrapWithBanner(spawn: AgentSpawn): string {
  return writeInitScript(spawn).command;
}
