import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { InferenceStreamEvent, InferenceToolBridge, InferenceToolSpec, ToolResult } from "@windline/sdk";
import { openToolBridge, type OpenToolBridgeResult } from "../src/tools.js";

const active: Array<{ client: Client; bridge: OpenToolBridgeResult }> = [];

afterEach(async () => {
  for (const connection of active.splice(0)) {
    await connection.client.close().catch(() => {});
    await connection.bridge.close();
  }
});

async function connectTools(
  specs: InferenceToolSpec[],
  readOnlyTools: readonly string[] | undefined,
  call: InferenceToolBridge["call"],
  signal = new AbortController().signal,
  events: InferenceStreamEvent[] = [],
  observeEvent?: (event: InferenceStreamEvent) => void,
) {
  const bridge: InferenceToolBridge = { list: () => specs, call };
  const opened = await openToolBridge(bridge, signal, (event) => {
    events.push(event);
    observeEvent?.(event);
  }, readOnlyTools);
  const transport = new StreamableHTTPClientTransport(new URL(opened.server.url), {
    requestInit: { headers: Object.fromEntries(opened.server.headers.map(({ name, value }) => [name, value])) },
  });
  const client = new Client({ name: "windline-tools-test", version: "1.0.0" });
  await client.connect(transport);
  active.push({ client, bridge: opened });
  return { client, opened, events };
}

const result: ToolResult = { content: [{ type: "text", text: "ok" }] };

describe("Windline Streamable HTTP tool bridge", () => {
  it("preserves raw JSON Schema and routes validated calls over MCP HTTP", async () => {
    let calledInput: unknown;
    const events: InferenceStreamEvent[] = [];
    const inputSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      description: "Top-level schema description.",
      properties: {
        code: { $ref: "#/$defs/code", description: "A code to validate." },
      },
      required: ["code"],
      $defs: { code: { type: "string", pattern: "^[A-Z]{2}$" } },
      allOf: [
        { properties: { code: { minLength: 2 } } },
        { properties: { code: { maxLength: 2 } } },
        { properties: { code: { pattern: "^[A-Z]" } } },
        { required: ["code"] },
      ],
      additionalProperties: false,
    };
    const spec: InferenceToolSpec = {
      name: "inspect",
      description: "A tool description that must be retained.",
      inputSchema,
    };
    const { client, opened } = await connectTools([spec], ["inspect"], async (_callId, _name, input) => {
      calledInput = input;
      return result;
    }, undefined, events);

    expect(opened.server).toMatchObject({ type: "http", name: "windline" });
    expect(new URL(opened.server.url).hostname).toBe("127.0.0.1");
    expect(opened.server.headers).toHaveLength(1);
    expect(opened.server.headers[0]?.name).toBe("Authorization");

    const listed = await client.listTools();
    expect(listed.tools).toHaveLength(1);
    expect(listed.tools[0]).toMatchObject({
      name: "inspect",
      description: "A tool description that must be retained.",
      inputSchema,
      annotations: { readOnlyHint: true },
    });

    const input = { code: "AB" };
    const response = await client.callTool({ name: "inspect", arguments: input });
    expect(response.isError).toBeUndefined();
    expect(response.content).toContainEqual({ type: "text", text: "ok" });
    expect(calledInput).toEqual(input);
    expect(events.filter((event) => event.type === "tool_call_start")).toMatchObject([
      { name: "inspect", input, mediation: "windline" },
    ]);
    expect(events.filter((event) => event.type === "tool_call_end")).toMatchObject([
      { name: "inspect", mediation: "windline", result },
    ]);
    const start = events.find((event) => event.type === "tool_call_start");
    const end = events.find((event) => event.type === "tool_call_end");
    expect(start?.type === "tool_call_start" ? start.callId : undefined).toBe(
      end?.type === "tool_call_end" ? end.callId : undefined,
    );

    const invalid = await client.callTool({ name: "inspect", arguments: { code: "a2" } });
    expect(invalid.isError).toBe(true);
    expect(calledInput).toEqual(input);
    expect(events.filter((event) => event.type === "tool_call_start")).toHaveLength(2);
    expect(events.filter((event) => event.type === "tool_call_end")).toHaveLength(2);
    const invalidEnd = events.filter((event) => event.type === "tool_call_end")[1];
    expect(invalidEnd?.type === "tool_call_end" ? invalidEnd.result.errorCode : undefined).toBe("TOOL_INVALID_INPUT");
  });

  it("exposes and dispatches only exact read-only names", async () => {
    const specs: InferenceToolSpec[] = [
      {
        name: "read_data",
        description: "Read data.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
      {
        name: "read_data_extra",
        description: "An unlisted tool.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ];
    const dispatched: string[] = [];
    const { client } = await connectTools(specs, ["read_data"], async (_callId, name) => {
      dispatched.push(name);
      return result;
    });

    const listed = await client.listTools();
    expect(listed.tools).toEqual([
      expect.objectContaining({ name: "read_data", annotations: { readOnlyHint: true } }),
    ]);

    const hiddenCall = await client.callTool({ name: "read_data_extra", arguments: {} });
    expect(hiddenCall.isError).toBe(true);
    expect(dispatched).toEqual([]);
  });

  it("exposes every tool without read-only annotations when no allowlist is configured", async () => {
    const specs: InferenceToolSpec[] = [
      { name: "read_data", description: "Read data.", inputSchema: { type: "object", properties: {} } },
      { name: "write_data", description: "Write data.", inputSchema: { type: "object", properties: {} } },
    ];
    const dispatched: string[] = [];
    const { client } = await connectTools(specs, undefined, async (_callId, name) => {
      dispatched.push(name);
      return result;
    });

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(["read_data", "write_data"]);
    expect(listed.tools.every((tool) => tool.annotations === undefined)).toBe(true);
    await client.callTool({ name: "write_data", arguments: {} });
    expect(dispatched).toEqual(["write_data"]);
  });

  it("exposes no tools for an explicitly empty read-only allowlist", async () => {
    const spec: InferenceToolSpec = {
      name: "read_data",
      description: "Read data.",
      inputSchema: { type: "object", properties: {} },
    };
    const { client } = await connectTools([spec], [], async () => result);
    expect((await client.listTools()).tools).toEqual([]);
  });

  it("requires the per-run bearer token and never returns it in an auth error", async () => {
    const spec: InferenceToolSpec = {
      name: "ping",
      description: "A small test tool.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    };
    const first = await openToolBridge({ list: () => [spec], call: async () => result }, new AbortController().signal, () => {}, ["ping"]);
    const second = await openToolBridge({ list: () => [spec], call: async () => result }, new AbortController().signal, () => {}, ["ping"]);
    active.push({ client: new Client({ name: "cleanup-only", version: "1.0.0" }), bridge: first });
    active.push({ client: new Client({ name: "cleanup-only", version: "1.0.0" }), bridge: second });

    const token = first.server.headers[0]?.value;
    expect(token).toMatch(/^Bearer [0-9a-f]{64}$/);
    expect(second.server.headers[0]?.value).not.toBe(token);

    for (const authorization of [undefined, "Bearer wrong", second.server.headers[0]?.value]) {
      const response = await fetch(first.server.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(response.status).toBe(401);
      const body = await response.text();
      expect(body).not.toContain(token ?? "token-missing");
      expect(body).not.toContain("wrong");
    }
  });

  it("turns run cancellation into one cancelled tool result and closes the listener", async () => {
    const controller = new AbortController();
    let markStarted!: () => void;
    let resolveEnded!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const ended = new Promise<void>((resolve) => { resolveEnded = resolve; });
    const events: InferenceStreamEvent[] = [];
    const spec: InferenceToolSpec = {
      name: "wait",
      description: "Wait for a deferred result.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    };
    const { client, opened } = await connectTools([spec], ["wait"], async () => {
      markStarted();
      return await new Promise<ToolResult>(() => {});
    }, controller.signal, events, (event) => {
      if (event.type === "tool_call_end") resolveEnded();
    });
    const pending = client.callTool({ name: "wait", arguments: {} }).catch(() => undefined);
    await started;

    controller.abort();
    await ended;
    await opened.close();
    await pending;

    const ends = events.filter((event) => event.type === "tool_call_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]?.type === "tool_call_end" ? ends[0].result : undefined).toMatchObject({
      cancelled: true,
      errorCode: "TOOL_RUN_CANCELLED",
    });
    let listenerClosed = false;
    try {
      await fetch(opened.server.url, { headers: Object.fromEntries(opened.server.headers.map(({ name, value }) => [name, value])) });
    } catch {
      listenerClosed = true;
    }
    expect(listenerClosed).toBe(true);
  });
});
