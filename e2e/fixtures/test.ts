import { test as base, expect } from "@playwright/test";
import { ApiClient, type SessionRecord } from "../support/api";
import { ClipboardHelper } from "../support/clipboard";
import { TestSandbox, type SandboxPaths } from "../support/sandbox";
import {
  WsCapture,
  WEBSOCKET_CAPTURE_INIT_SCRIPT,
} from "../support/websocket-capture";

export interface E2eFixtures {
  api: ApiClient;
  wsCapture: WsCapture;
  clipboard: ClipboardHelper;
  sandbox: TestSandbox;
}

export const test = base.extend<E2eFixtures>({
  // Install the WebSocket wrapper on the BrowserContext before any page script
  // can construct a WebSocket, guaranteeing complete sent-frame capture.
  context: async ({ context }, use) => {
    await context.addInitScript({
      content: WEBSOCKET_CAPTURE_INIT_SCRIPT,
    });
    await use(context);
  },

  sandbox: async ({ request, baseURL }, use) => {
    const meta = test.info().config.metadata as Partial<SandboxPaths>;
    const serverPaths: SandboxPaths = {
      homeDir: String(meta.homeDir || process.env.STOA_E2E_HOME_DIR),
      stoaHome: String(meta.stoaHome || process.env.STOA_E2E_STOA_HOME),
      dbPath: String(meta.dbPath || process.env.STOA_E2E_DB_PATH),
    };
    if (!baseURL) throw new Error("Playwright baseURL must be configured");

    const holder: { current: TestSandbox | null } = { current: null };
    const trackedApi = new ApiClient(
      request,
      baseURL,
      (session: SessionRecord) => holder.current?.noteSessionCreated(session)
    );
    const sandbox = new TestSandbox(trackedApi, serverPaths);
    holder.current = sandbox;
    try {
      await use(sandbox);
    } finally {
      await sandbox.cleanup();
    }
  },

  // Always return the sandbox-tracked ApiClient so every session created via
  // the api fixture is cleaned up (PTY killed, DB row deleted) at test end.
  api: async ({ sandbox }, use) => {
    await use(sandbox.api);
  },

  wsCapture: async ({ page }, use) => {
    await use(new WsCapture(page));
  },

  clipboard: async ({ context, page }, use) => {
    const helper = new ClipboardHelper(context, page);
    await helper.grant();
    await use(helper);
  },
});

export { expect };

/**
 * Guard helper for specs: assert the page's baseURL points at our dedicated
 * loopback port (never a developer server) and the DB path is the temp one.
 */
export function assertIsolatedConfig(baseURL: string | undefined): void {
  if (!baseURL) throw new Error("Missing baseURL");
  const parsed = new URL(baseURL);
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error(
      `Refusing to run E2E against non-loopback host: ${baseURL}`
    );
  }
  const expectedPort = process.env.STOA_E2E_PORT || "3187";
  if (parsed.port !== expectedPort) {
    throw new Error(
      `Refusing to run E2E on unexpected port ${parsed.port} (expected ${expectedPort})`
    );
  }
  const dbPath = String(test.info().config.metadata.dbPath || "");
  if (!dbPath || !dbPath.includes("stoa-e2e-server-")) {
    throw new Error(
      `Refusing to run E2E with non-temporary DB path: ${dbPath}`
    );
  }
}
