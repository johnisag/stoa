/**
 * Terminal WebSocket connection handlers extracted from server.ts (tmux attach
 * shell and shared `PtyTransport` + `AttachSession` mode).
 *
 * Wire contract, malformed-frame handling, dimension gates, and detach-on-close
 * semantics are unchanged; transport, session lookup, fence, and spawn are
 * injected by server.ts (or tests) so handlers run without a live DB/daemon/PTY.
 */
import type * as pty from "node-pty";
import type { WebSocket } from "ws";
import { defaultInteractiveShell, homeDir } from "./platform";
import type { PtyTransport } from "./session-backend/pty/transport";
import { AttachSession } from "./session-backend/pty/attach-session";
import { isValidTerminalSize } from "./terminal-dimensions";
import type { Session } from "./db";
import { genericBackendKeyAccessFailure } from "./session-route-access";
import { closeViewerSocket, makeBoundedSender } from "./server-ws";

export function handleTmuxTerminalConnection(
  ws: WebSocket,
  deps: { spawnPty: typeof pty.spawn }
): void {
  const { spawnPty } = deps;
  let ptyProcess: pty.IPty;
  let ptyCols = 80;
  let ptyRows = 24;
  try {
    const shell = defaultInteractiveShell();
    const home = homeDir();
    const minimalEnv: { [key: string]: string } = {
      PATH: process.env.PATH || "",
      HOME: home,
      USER: process.env.USER || "",
      SHELL: shell,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      LANG: process.env.LANG || "en_US.UTF-8",
    };

    ptyProcess = spawnPty(shell, [], {
      name: "xterm-256color",
      cols: 80,
      rows: 24,
      cwd: home,
      env: minimalEnv,
    });
  } catch (err) {
    console.error("Failed to spawn pty:", err);
    ws.send(
      JSON.stringify({ type: "error", message: "Failed to start terminal" })
    );
    ws.close();
    return;
  }

  const send = makeBoundedSender(ws);

  ptyProcess.onData((data: string) => {
    send({ type: "output", data });
  });

  ptyProcess.onExit(({ exitCode }) => {
    if (send({ type: "exit", code: exitCode })) ws.close();
  });

  ws.on("message", (message: Buffer) => {
    try {
      const msg = JSON.parse(message.toString());
      switch (msg.type) {
        case "input":
          if (typeof msg.data === "string") ptyProcess.write(msg.data);
          break;
        case "resize":
          // Skip a no-op resize: an identical SIGWINCH makes tmux repaint.
          if (
            isValidTerminalSize(msg.cols, msg.rows) &&
            (msg.cols !== ptyCols || msg.rows !== ptyRows)
          ) {
            ptyProcess.resize(msg.cols, msg.rows);
            ptyCols = msg.cols;
            ptyRows = msg.rows;
          }
          break;
        case "command":
          if (typeof msg.data === "string") ptyProcess.write(msg.data + "\r");
          break;
      }
    } catch (err) {
      console.error("Error parsing message:", err);
    }
  });

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      ptyProcess.kill();
    } catch {
      // Shell pty already exited.
    }
  };
  ws.on("close", cleanup);
  ws.on("error", (err) => {
    console.error("WebSocket error:", err);
    cleanup();
  });
}

export interface PtyTerminalConnectionDeps {
  listSessions: () => readonly Session[];
  isFenced: (key: string) => boolean;
}

export function handlePtyTerminalConnection(
  ws: WebSocket,
  transport: PtyTransport,
  deps: PtyTerminalConnectionDeps
): void {
  let session: AttachSession | null = null;
  const send = makeBoundedSender(ws, () => session?.detach());

  session = new AttachSession(
    transport,
    {
      output: (data) => {
        send({ type: "output", data });
      },
      exit: (code) => {
        send({ type: "exit", code });
      },
      error: (message) => {
        send({ type: "error", message });
      },
      reset: () => {
        send({ type: "reset" });
      },
      close: () => {
        closeViewerSocket(ws, () => session?.detach());
      },
    },
    (key) => deps.isFenced(key)
  );
  const activeSession = session;

  ws.on("message", (message: Buffer) => {
    try {
      const msg = JSON.parse(message.toString());
      switch (msg.type) {
        case "attach":
          if (typeof msg.key !== "string") {
            send({ type: "error", message: "Invalid session key" });
            break;
          }
          {
            const stored = deps.listSessions();
            const failure = genericBackendKeyAccessFailure(stored, msg.key);
            if (failure) {
              send({ type: "error", message: failure });
              break;
            }
          }
          void activeSession.attach(
            msg.key,
            msg.spawn,
            msg.observer,
            msg.cols,
            msg.rows
          );
          break;
        case "input":
          if (typeof msg.data === "string") activeSession.write(msg.data);
          break;
        case "command":
          if (typeof msg.data === "string")
            activeSession.write(msg.data + "\r");
          break;
        case "resize":
          if (isValidTerminalSize(msg.cols, msg.rows)) {
            activeSession.resize(msg.cols, msg.rows);
          }
          break;
      }
    } catch (err) {
      console.error("Error parsing message:", err);
    }
  });

  // Disconnect or backpressure close detaches this viewer but leaves the
  // durable PTY session running.
  ws.on("close", () => activeSession.detach());
  ws.on("error", (err) => {
    console.error("WebSocket error:", err);
    activeSession.detach();
  });
}
