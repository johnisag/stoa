import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  InMemoryTransport,
  type JSONRPCMessage,
} from "@modelcontextprotocol/server";
import { serveOrchestrationStdio } from "@/mcp/orchestration-server";
import { emitGenAiEvent } from "../lib/telemetry/otel";

vi.mock("../lib/telemetry/otel", () => ({ emitGenAiEvent: vi.fn() }));

const emitMock = vi.mocked(emitGenAiEvent);

describe("MCP SDK v2 orchestration server", () => {
  const connected: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    await Promise.all(connected.splice(0).map((item) => item.close()));
  });

  function responseCollector() {
    const responses = new Map<string | number, JSONRPCMessage>();
    return {
      responses,
      onmessage(message: JSONRPCMessage) {
        if ("id" in message && message.id != null)
          responses.set(message.id, message);
      },
    };
  }

  async function waitForResponse(
    responses: Map<string | number, JSONRPCMessage>,
    id: string | number
  ) {
    await vi.waitFor(() => expect(responses.has(id)).toBe(true));
    return responses.get(id);
  }

  it("pins the split v2 server package without the monolithic v1 SDK", () => {
    const packageJson = JSON.parse(
      readFileSync(join(process.cwd(), "package.json"), "utf8")
    ) as { dependencies?: Record<string, string> };
    const lockfile = JSON.parse(
      readFileSync(join(process.cwd(), "package-lock.json"), "utf8")
    ) as { packages?: Record<string, { version?: string }> };

    expect(packageJson.dependencies?.["@modelcontextprotocol/server"]).toMatch(
      /^2\./
    );
    expect(packageJson.dependencies).not.toHaveProperty(
      "@modelcontextprotocol/sdk"
    );
    expect(
      lockfile.packages?.["node_modules/@modelcontextprotocol/server"]?.version
    ).toMatch(/^2\./);
    expect(lockfile.packages).not.toHaveProperty(
      "node_modules/@modelcontextprotocol/sdk"
    );
  });

  it("serves a native 2026-07-28 request without legacy initialization", async () => {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const handle = serveOrchestrationStdio({ transport: serverTransport });
    connected.push(clientTransport, handle);
    const collector = responseCollector();
    clientTransport.onmessage = collector.onmessage;
    await clientTransport.start();
    const modernMeta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": {
        name: "stoa-modern-test",
        version: "1.0.0",
      },
      "io.modelcontextprotocol/clientCapabilities": {},
    };

    await clientTransport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: {
        _meta: modernMeta,
      },
    });
    expect(await waitForResponse(collector.responses, 1)).toMatchObject({
      result: {
        resultType: "complete",
        supportedVersions: expect.arrayContaining(["2026-07-28"]),
        capabilities: { tools: {} },
      },
    });
    const discovery = (await waitForResponse(collector.responses, 1)) as {
      result?: { capabilities?: Record<string, unknown> };
    };
    expect(discovery.result?.capabilities).not.toHaveProperty("tasks");
    expect(discovery.result?.capabilities).not.toHaveProperty("resources");
    expect(discovery.result?.capabilities).not.toHaveProperty("prompts");

    await clientTransport.send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {
        _meta: modernMeta,
      },
    });

    expect(await waitForResponse(collector.responses, 2)).toMatchObject({
      result: {
        resultType: "complete",
        tools: expect.arrayContaining([
          expect.objectContaining({ name: "fleet_get_capabilities" }),
          expect.objectContaining({ name: "fleet_supervisor_snapshot" }),
          expect.objectContaining({ name: "fleet_request_action" }),
        ]),
      },
    });

    await clientTransport.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "fleet_create_run",
        arguments: {},
        _meta: modernMeta,
      },
    });
    expect(await waitForResponse(collector.responses, 3)).toMatchObject({
      result: {
        resultType: "complete",
        isError: true,
        content: [
          expect.objectContaining({
            text: expect.stringContaining("capabilityToken is required"),
          }),
        ],
      },
    });

    await clientTransport.send({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "not_a_stoa_tool",
        arguments: {},
        _meta: modernMeta,
      },
    });
    expect(await waitForResponse(collector.responses, 5)).toMatchObject({
      error: {
        code: -32602,
        message: expect.stringContaining("Unknown tool"),
      },
    });

    await clientTransport.send({
      jsonrpc: "2.0",
      id: 6,
      method: "tasks/get",
      params: { taskId: "unsupported", _meta: modernMeta },
    });
    expect(await waitForResponse(collector.responses, 6)).toMatchObject({
      error: { code: -32601 },
    });

    await clientTransport.send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/list",
      params: {},
    });
    expect(await waitForResponse(collector.responses, 4)).toMatchObject({
      error: {
        code: -32602,
        message: expect.stringContaining("_meta envelope"),
      },
    });
  });

  it("negotiates a legacy client through Stoa's v2 stdio entry", async () => {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const handle = serveOrchestrationStdio({ transport: serverTransport });
    connected.push(clientTransport, handle);
    const collector = responseCollector();
    clientTransport.onmessage = collector.onmessage;
    await clientTransport.start();

    await clientTransport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "stoa-test", version: "1.0.0" },
      },
    });
    expect(await waitForResponse(collector.responses, 1)).toMatchObject({
      result: {
        protocolVersion: "2025-11-25",
        serverInfo: { name: "stoa-orchestration", version: "2.0.0" },
        capabilities: { tools: {} },
      },
    });

    await clientTransport.send({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    await clientTransport.send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    const listed = (await waitForResponse(collector.responses, 2)) as {
      result?: { tools?: Array<{ name?: string }> };
    };
    const names = listed.result?.tools?.map((tool) => tool.name) ?? [];
    expect(names).toContain("fleet_request_action");
    expect(names).toContain("fleet_get_capabilities");
    expect(names).toContain("fleet_list_runs");
    expect(names).toContain("fleet_get_run");
    expect(names).toContain("fleet_supervisor_snapshot");
    expect(names).toContain("fleet_create_run");
    expect(names).toContain("fleet_plan_run");
    expect(names).toContain("fleet_approve_run");
    expect(names).toContain("fleet_merge_run");
    expect(names).not.toContain("fleet_tick_run");
    expect(names).not.toContain("fleet_cleanup_run");
  });
});

describe("MCP tool result and unknown-tool boundaries", () => {
  const connected: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    await Promise.all(connected.splice(0).map((item) => item.close()));
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  function jsonResponse(body: unknown) {
    return { json: async () => body } as Response;
  }

  async function connectLegacyCaller() {
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const handle = serveOrchestrationStdio({ transport: serverTransport });
    connected.push(clientTransport, handle);
    const responses = new Map<string | number, JSONRPCMessage>();
    clientTransport.onmessage = (message) => {
      if ("id" in message && message.id != null)
        responses.set(message.id, message);
    };
    await clientTransport.start();
    await clientTransport.send({
      jsonrpc: "2.0",
      id: "init",
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "mcp-tool-results-test", version: "1.0.0" },
      },
    });
    await vi.waitFor(() => expect(responses.has("init")).toBe(true));
    await clientTransport.send({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });

    let nextId = 1;
    return async (name: string, args: Record<string, unknown>) => {
      const id = nextId++;
      await clientTransport.send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });
      await vi.waitFor(() => expect(responses.has(id)).toBe(true));
      return responses.get(id) as {
        result?: {
          isError?: boolean;
          content?: Array<{ type: string; text?: string }>;
        };
        error?: { code: number; message: string };
      };
    };
  }

  it("returns -32602 without fetching for unknown and unadvertised Fleet tools", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}));
    vi.stubGlobal("fetch", fetchMock);
    const call = await connectLegacyCaller();

    const names = [
      "not_a_stoa_tool",
      "fleet_tick_run",
      "fleet_cleanup_run",
      "fleet_kill_worker",
      "fleet_retry_task",
    ];
    for (const name of names) {
      const res = await call(name, {});
      expect(res.result).toBeUndefined();
      expect(res.error?.code).toBe(-32602);
      expect(res.error?.message).toContain(`Unknown tool: ${name}`);
      // Thrown inside tools/call's try block → the catch emits an error span.
      expect(emitMock).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: name,
          statusCode: 2,
          statusMessage: expect.stringContaining(`Unknown tool: ${name}`),
        })
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses only isError for tool results and telemetry status, never Error: text", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/orchestrate/workers/missing")) {
        return jsonResponse({ error: "worker not found" });
      }
      if (url.includes("/api/orchestrate/workers/w-ok")) {
        return jsonResponse({ output: "Error: compiler diagnostic" });
      }
      if (url.includes("/api/memory")) {
        return jsonResponse({ entry: { value: "note body" } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const call = await connectLegacyCaller();

    const compiler = await call("get_worker_output", { workerId: "w-ok" });
    expect(compiler.error).toBeUndefined();
    expect(compiler.result?.isError).not.toBe(true);
    expect(compiler.result?.content?.[0]?.text).toBe(
      "Error: compiler diagnostic"
    );
    expect(emitMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        toolName: "get_worker_output",
        statusCode: 1,
        statusMessage: undefined,
      })
    );

    const memory = await call("memory_get", { key: "Error" });
    expect(memory.result?.isError).not.toBe(true);
    expect(memory.result?.content?.[0]?.text).toBe("Error: note body");
    expect(emitMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        toolName: "memory_get",
        statusCode: 1,
        statusMessage: undefined,
      })
    );

    const failed = await call("get_worker_output", { workerId: "missing" });
    expect(failed.error).toBeUndefined();
    expect(failed.result?.isError).toBe(true);
    expect(failed.result?.content?.[0]?.text).toBe("Error: worker not found");
    expect(emitMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        toolName: "get_worker_output",
        statusCode: 2,
        statusMessage: "Error: worker not found",
      })
    );
  });
});
