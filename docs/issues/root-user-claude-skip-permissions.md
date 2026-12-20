# Claude Code --dangerously-skip-permissions Fails as Root

**Status:** Resolved (`d2bb613`, 2026-03-22). The fix lives in `lib/banner.ts` (`generateInitScript`) and `app/api/sessions/[id]/summarize/route.ts` (`buildForkSpawn`).

## Problem

When Stoa is running on a VM as root (common for self-hosted setups), sessions using Claude Code with auto-approve enabled would immediately exit. The tmux session would flash the banner and die — no error visible to the user.

## Symptoms

- Tmux session shows `[exited]` immediately after attaching
- The Stoa UI shows the session but the terminal is dead
- Other providers (Codex, etc.) are unaffected

## Root Cause

Claude Code explicitly blocks `--dangerously-skip-permissions` when running as root/sudo for security reasons:

```
--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons
```

The init script (`/api/sessions/init-script`) generates a shell script that runs `exec claude --dangerously-skip-permissions`. When running as root, Claude exits with this error, and since `exec` replaces the shell process, the tmux session dies instantly.

## How We Debugged It

1. Checked if the init script file existed in `/tmp` — it did
2. Checked if the project directory existed — it did
3. Checked if `claude` was in PATH and working — it was
4. Reproduced by running the init script inside a test tmux session with `sleep 30` after it to capture the output:
   ```bash
   tmux new-session -d -s test "bash /tmp/stoa-init-*.sh; echo EXIT: $?; sleep 30"
   tmux capture-pane -t test -p
   ```
5. This revealed the `--dangerously-skip-permissions cannot be used with root/sudo` error

## Fix

Set the `IS_SANDBOX=1` environment variable before launching Claude when running as root. This signals to Claude Code that the environment is a sandboxed/containerized setup where root is expected.

**`lib/banner.ts`** — Root detection in the generated shell script (`generateInitScript`). `app/api/sessions/init-script/route.ts` only calls `writeInitScript` from that module:

```bash
if [ "$(id -u)" = "0" ]; then
  export IS_SANDBOX=1
fi
```

**`app/api/sessions/[id]/summarize/route.ts`** — Root detection for the summarize endpoint, which also spawns Claude directly. It checks for root and passes the result to `buildForkSpawn`, which prefixes the shell command only when auto-approve is on:

```typescript
const isRoot = process.getuid?.() === 0;
const envPrefix = autoApprove && isRoot ? "IS_SANDBOX=1 " : "";
```

## Lesson

When sessions die immediately with no visible error, run the init script manually with a trailing `sleep` to capture output before the tmux pane closes. The `exec` in the script replaces the shell, so any error from the agent command kills the session silently.
