import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InferenceRunRequest, InferenceStreamEvent, ModelInfo, PluginContext } from "@windline/sdk";
import { AcpRpcError } from "../src/errors.js";
import { DevinRuntime, type DevinRuntimeDependencies, type DevinSessionTransport } from "../src/runtime.js";
import type { AcpRecord, AcpTransportOptions } from "../src/acp.js";

const roots: string[] = [];
const runtimes: DevinRuntime[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

type Scenario = {
  resume?: string;
  missingLoad?: boolean;
  mismatchModelOption?: boolean;
  allowCurrentModelOption?: boolean;
  noSpeedOption?: boolean;
  noModeOption?: boolean;
  hangPrompt?: boolean;
  prompt?: (transport: FakeAcp, sessionId: string) => Promise<AcpRecord>;
};

const baseConfigOptions = (mismatchModelOption = false, noSpeedOption = false, noModeOption = false): AcpRecord[] => [
  ...(!noModeOption ? [{ id: "mode", category: "mode", currentValue: "accept-edits", options: ["ask", "accept-edits"] }] : []),
  {
    id: "model",
    category: "model",
    currentValue: mismatchModelOption ? "swe-2-1-priority" : "swe-2-1-priority",
    options: mismatchModelOption ? ["swe-2-1-priority"] : ["swe-2-1-medium", "swe-2-1-priority"],
  },
  { id: "thought_level", category: "thought_level", currentValue: "high", options: ["low", "medium", "high"] },
  ...(!noSpeedOption ? [{ id: "speed", category: "speed", currentValue: "ultrafast", options: ["standard", "ultrafast"] }] : []),
];

class FakeAcp implements DevinSessionTransport {
  readonly requests: Array<{ method: string; params: AcpRecord; options?: { signal?: AbortSignal } }> = [];
  readonly notifications: Array<{ method: string; params: AcpRecord }> = [];
  readonly permissionAnswers: AcpRecord[] = [];
  configOptions = baseConfigOptions();
  closed = 0;
  promptStarted!: () => void;
  readonly promptStartedPromise = new Promise<void>((resolve) => { this.promptStarted = resolve; });
  private readonly options: AcpTransportOptions;
  private readonly scenario: Scenario;

  constructor(options: AcpTransportOptions, scenario: Scenario) {
    this.options = options;
    this.scenario = scenario;
    this.configOptions = baseConfigOptions(scenario.mismatchModelOption, scenario.noSpeedOption, scenario.noModeOption);
  }

  notify(method: string, params: AcpRecord = {}): void {
    this.notifications.push({ method, params });
  }

  async request(method: string, params: AcpRecord = {}, options: { signal?: AbortSignal } = {}): Promise<unknown> {
    this.requests.push({ method, params, options });
    if (method === "initialize") {
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: { _meta: { "cognition.ai/force": true } } },
          mcpCapabilities: { http: true },
        },
      };
    }
    if (method === "session/load") {
      const sessionId = String(params.sessionId);
      this.options.onNotification?.("session/update", {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "replayed" } },
      });
      if (this.scenario.missingLoad) throw new AcpRpcError(-32016, "Session not found");
      return { sessionId, configOptions: structuredClone(this.configOptions) };
    }
    if (method === "session/new") {
      return { sessionId: "native-new", configOptions: structuredClone(this.configOptions) };
    }
    if (method === "session/set_config_option") {
      const configId = String(params.configId);
      const option = this.configOptions.find((item) => item.id === configId);
      if (option) option.currentValue = params.value;
      return { configOptions: structuredClone(this.configOptions) };
    }
    if (method === "session/prompt") {
      const sessionId = String(params.sessionId);
      this.promptStarted();
      if (this.scenario.hangPrompt) {
        return await new Promise((_resolve, reject) => {
          const abort = () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          };
          options.signal?.addEventListener("abort", abort, { once: true });
        });
      }
      if (this.scenario.prompt) return await this.scenario.prompt(this, sessionId);
      this.options.onNotification?.("session/update", {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
      });
      this.options.onNotification?.("session/update", {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          used: 99,
          size: 100_000,
          _meta: { "cognition.ai/inputTokens": 8_631, "cognition.ai/outputTokens": 30 },
        },
      });
      return {
        stopReason: "end_turn",
        usage: { totalTokens: 8_661, inputTokens: 8_631, outputTokens: 30, cachedReadTokens: 8_448 },
      };
    }
    if (method === "session/close") return {};
    throw new Error(`unexpected fake ACP request ${method}`);
  }

  async close(): Promise<void> {
    this.closed += 1;
  }
}

type Fixture = {
  logs: string[];
  runtime: DevinRuntime;
  transport: FakeAcp;
  options: AcpTransportOptions[];
  preparation: Array<{ dataDir: string; cwd: string; req: InferenceRunRequest; signal?: AbortSignal; config?: { handoffTokenCap?: number; sessionCacheTtlDays?: number } }>;
  commits: Array<{ id: string; contextTokens?: number }>;
  fallbacks: number[];
  bridgeCloses: number[];
  bridgeToolNames: string[][];
  bridgeAllowlists: Array<readonly string[] | undefined>;
  preparedToolNames: string[][];
  permissions: string[];
  root: string;
  workspace: string;
  isolatedCwd: string;
  transportReady: Promise<FakeAcp>;
  updateConfig(config: Record<string, unknown>): void;
};

async function makeFixture(
  config: Record<string, unknown> = { allowNativeTools: true },
  scenario: Scenario = {},
  deniedPermission?: string,
): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "windline-devin-runtime-"));
  roots.push(root);
  const workspace = join(root, "original-project");
  const isolatedCwd = join(root, "private-workspace");
  await mkdir(workspace);
  await mkdir(isolatedCwd);

  const model: ModelInfo = {
    provider: "windline-devin",
    id: "swe-2-1-low",
    label: "SWE-2.1 Low",
    supportsTools: true,
    supportsStreaming: true,
    contextWindow: 128_000,
    metadata: { familyUid: "swe-2-1" },
  };
  const auth = {
    environment: { DEVIN_PRIVATE_HOME: join(root, "auth-home") },
    fingerprint: "non-secret-profile-fingerprint",
    configured: false,
    cwd: isolatedCwd,
    executable: "devin-test-double",
  };
  const options: AcpTransportOptions[] = [];
  const commits: Array<{ id: string; contextTokens?: number }> = [];
  const preparation: Array<{ dataDir: string; cwd: string; req: InferenceRunRequest; signal?: AbortSignal; config?: { handoffTokenCap?: number; sessionCacheTtlDays?: number } }> = [];
  const fallbacks = [0];
  const bridgeCloses = [0];
  const bridgeToolNames: string[][] = [];
  const bridgeAllowlists: Array<readonly string[] | undefined> = [];
  const preparedToolNames: string[][] = [];
  const permissions: string[] = [];
  let transport: FakeAcp | undefined;
  let resolveTransport!: (value: FakeAcp) => void;
  const transportReady = new Promise<FakeAcp>((resolve) => { resolveTransport = resolve; });
  const dependencies: DevinRuntimeDependencies = {
    resolveAuth: async (_context, config) => config.minimizeNativeTools ? { ...auth, agentConfigPath: "minimal.json" } : auth,
    fetchModels: async () => [model],
    resolveModel: () => ({
      id: "swe-2-1-low",
      contextWindow: 128_000,
      modelValue: "swe-2-1-medium",
      thoughtLevel: "low",
      speed: "standard",
      modelOptions: scenario.allowCurrentModelOption ? ["swe-2-1-medium", "swe-2-1-priority"] : ["swe-2-1-medium"],
    }),
    prepareTurn: async (args) => {
      preparation.push({ dataDir: args.dataDir, cwd: args.cwd, req: args.req, signal: args.opts.signal, config: args.config });
      preparedToolNames.push(args.opts.tools?.list().map((tool) => tool.name) ?? []);
      return {
        content: [{ type: "text", text: "/context" }],
        ...(scenario.resume ? { resume: scenario.resume } : {}),
        fallback: async () => {
          fallbacks[0] += 1;
          return { content: [{ type: "text", text: "Recovered handoff" }] };
        },
        commit: async (id: string, contextTokens?: number) => commits.push({ id, contextTokens }),
        close: async () => undefined,
      } as never;
    },
    openToolBridge: async (bridge, _signal, _emit, readOnlyTools) => {
      bridgeToolNames.push(bridge.list().map((tool) => tool.name));
      bridgeAllowlists.push(readOnlyTools);
      return {
      server: { type: "http", name: "windline", url: "http://127.0.0.1:45321/mcp", headers: [{ name: "Authorization", value: "Bearer test" }] },
      close: async () => { bridgeCloses[0] += 1; },
      };
    },
    transportFactory: (transportOptions) => {
      options.push(transportOptions);
      transport = new FakeAcp(transportOptions, scenario);
      resolveTransport(transport);
      return transport;
    },
  };

  const logs: string[] = [];
  let currentConfig = structuredClone(config);
  const configListeners = new Set<(next: Record<string, unknown>, previous: Record<string, unknown>) => void>();
  const context = {
    log: (line: string) => logs.push(line),
    name: "windline-devin",
    dataDir: join(root, "provider-data"),
    config: {
      get: () => currentConfig,
      onChange: (listener: (next: Record<string, unknown>, previous: Record<string, unknown>) => void) => {
        configListeners.add(listener);
        return () => configListeners.delete(listener);
      },
    },
    missingWantedScopes: [],
    scopes: { providers: () => [], call: async () => undefined, as: () => undefined },
    permissions: {
      check: ({ permission }: { permission: string }) => {
        permissions.push(permission);
        return { allowed: permission !== deniedPermission };
      },
    },
    tokens: { verifyDelegation: () => undefined },
    emit: async (_scope: string, _event: string, data: unknown, run?: (envelope: { data: unknown }) => unknown) => {
      const result = await run?.({ data });
      return { cancelled: false, cancels: [], errors: [], result };
    },
  } as unknown as PluginContext;
  const runtime = new DevinRuntime(dependencies);
  runtimes.push(runtime);
  await runtime.open(context);
  return {
    runtime,
    logs,
    get transport() { return transport!; },
    options,
    preparation,
    commits,
    fallbacks,
    bridgeCloses,
    bridgeToolNames,
    bridgeAllowlists,
    preparedToolNames,
    permissions,
    root,
    workspace,
    isolatedCwd,
    transportReady,
    updateConfig(next) {
      const previous = currentConfig;
      currentConfig = structuredClone(next);
      for (const listener of configListeners) listener(currentConfig, previous);
    },
  };
}

function userRequest(extra: Partial<InferenceRunRequest> = {}): InferenceRunRequest {
  return {
    model: "swe-2-1-low",
    allowNativeTools: true,
    messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "/context" }] }],
    ...extra,
  };
}

function weatherTools() {
  return {
    list: () => [{
      name: "get_weather",
      description: "Get the weather.",
      inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
    }],
    call: async () => ({ content: [{ type: "text" as const, text: "sunny" }] }),
  };
}

function update(transport: FakeAcp, sessionId: string, value: AcpRecord): void {
  const options = (transport as unknown as { options: AcpTransportOptions }).options;
  options.onNotification?.("session/update", { sessionId, update: value });
}

describe("Devin ACP inference runtime", () => {
  it("uses the private auth profile, selects exact model settings, frames slash commands, and maps usage", async () => {
    const fixture = await makeFixture();
    const events: InferenceStreamEvent[] = [];
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: fixture.workspace }), {
      onEvent: (event) => events.push(event),
      requestApproval: async () => true,
    });

    expect(result).toMatchObject({ reason: "stop", text: "answer", effortUsed: "low" });
    expect(result.usage).toEqual({
      inputTokens: 8_631,
      outputTokens: 30,
      cacheReadTokens: 8_448,
      contextTokens: 99,
    });
    expect(fixture.options[0]?.args).toEqual(["--permission-mode", "normal", "acp", "--process-model", "in-process", "--model", "swe-2-1-low"]);
    expect(fixture.options[0]?.cwd).toBe(fixture.isolatedCwd);
    expect(fixture.options[0]?.env).toEqual({ DEVIN_PRIVATE_HOME: join(fixture.root, "auth-home") });
    expect(fixture.transport.requests.find((item) => item.method === "initialize")?.params.clientCapabilities).toMatchObject({ session: { compaction: {} } });
    expect(fixture.preparation[0]?.cwd).toBe(fixture.workspace);
    expect(fixture.preparation[0]?.signal).toBeDefined();
    expect(fixture.transport.requests.find((item) => item.method === "initialize")?.params).not.toHaveProperty("models");

    const setCalls = fixture.transport.requests.filter((item) => item.method === "session/set_config_option");
    expect(setCalls.map((item) => [item.params.configId, item.params.value])).toEqual([
      ["model", "swe-2-1-medium"],
      ["thought_level", "low"],
      ["speed", "standard"],
    ]);
    expect(fixture.transport.configOptions.find((item) => item.id === "mode")?.currentValue).toBe("accept-edits");
    expect(fixture.transport.requests.find((item) => item.method === "session/new")?.params).not.toHaveProperty("mode");
    const prompt = fixture.transport.requests.find((item) => item.method === "session/prompt");
    expect(prompt?.params.prompt).toEqual([{ type: "text", text: "User message:\n/context" }]);
    expect(fixture.commits).toEqual([{ id: "native-new", contextTokens: 99 }]);
    expect(fixture.transport.requests.some((item) => item.method === "session/close")).toBe(true);
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
  });

  it("suppresses load replay, allows only correlated Windline MCP calls, and reports other native calls", async () => {
    const approvals: Array<{ prompt: string; toolCallId?: string; metadata?: Record<string, unknown> }> = [];
    const fixture = await makeFixture({ allowNativeTools: true, readOnlyTools: ["get_weather"] }, {
      resume: "native-existing",
      prompt: async (transport, sessionId) => {
        update(transport, sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "continued" } });
        update(transport, sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "mcp_call_tool:0#abc",
          title: "Calling get_weather from windline",
          rawInput: { city: "Paris" },
          _meta: {
            "cognition.ai/toolName": "mcp__windline__get_weather",
            "cognition.ai/eventType": "mcp_tool_call",
            "cognition.ai/inferenceToolName": "mcp__windline__get_weather",
          },
        });
        const mcpAllowed = await (transport as unknown as { options: AcpTransportOptions }).options.onRequest!("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "mcp_call_tool:0#abc", _meta: { "cognition.ai/permissionRule": "mcp__windline__get_weather" } },
          options: [{ optionId: "allow-once", kind: "allow_once" }, { optionId: "reject-once", kind: "reject_once" }],
        }) as AcpRecord;
        transport.permissionAnswers.push(mcpAllowed);
        update(transport, sessionId, { sessionUpdate: "tool_call_update", toolCallId: "mcp_call_tool:0#abc", status: "completed" });

        update(transport, sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "native-list#1",
          title: "List MCP tools",
          rawInput: {},
          _meta: { "cognition.ai/inferenceToolName": "mcp_list_tools" },
        });
        update(transport, sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "native-read#2",
          title: "Read a file",
          rawInput: { path: "sample.txt" },
          _meta: { "cognition.ai/inferenceToolName": "read" },
        });
        const mismatchedRule = await (transport as unknown as { options: AcpTransportOptions }).options.onRequest!("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "native-read#2", _meta: { "cognition.ai/permissionRule": "edit" } },
          options: [{ optionId: "allow-mismatch", kind: "allow_once" }, { optionId: "reject-mismatch", kind: "reject_once" }],
        }) as AcpRecord;
        expect(mismatchedRule).toEqual({ outcome: { outcome: "selected", optionId: "reject-mismatch" } });
        update(transport, sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "native-bad-input#3",
          title: "Malformed read input",
          rawInput: [],
          _meta: { "cognition.ai/inferenceToolName": "read" },
        });
        const malformedInput = await (transport as unknown as { options: AcpTransportOptions }).options.onRequest!("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "native-bad-input#3", _meta: { "cognition.ai/permissionRule": "read" } },
          options: [{ optionId: "allow-malformed", kind: "allow_once" }, { optionId: "reject-malformed", kind: "reject_once" }],
        }) as AcpRecord;
        expect(malformedInput).toEqual({ outcome: { outcome: "selected", optionId: "reject-malformed" } });
        const nativeApproved = await (transport as unknown as { options: AcpTransportOptions }).options.onRequest!("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "native-read#2", _meta: { "cognition.ai/permissionRule": "read" } },
          options: [{ optionId: "allow-native", kind: "allow_once" }, { optionId: "reject-native", kind: "reject_once" }, { optionId: "reject-always", kind: "reject_always" }],
        }) as AcpRecord;
        transport.permissionAnswers.push(nativeApproved);
        const repeatedNativePrompt = await (transport as unknown as { options: AcpTransportOptions }).options.onRequest!("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "native-read#2", _meta: { "cognition.ai/permissionRule": "read" } },
          options: [{ optionId: "allow-native-again", kind: "allow_once" }, { optionId: "reject-native-again", kind: "reject_once" }],
        }) as AcpRecord;
        expect(repeatedNativePrompt).toEqual({ outcome: { outcome: "selected", optionId: "reject-native-again" } });
        update(transport, sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: "native-read#2",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "denied" } }],
        });

        update(transport, sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "unknown-mcp#3",
          title: "Unregistered Windline tool",
          rawInput: {},
          _meta: {
            "cognition.ai/eventType": "mcp_tool_call",
            "cognition.ai/inferenceToolName": "mcp__windline__not_registered",
          },
        });
        const unknownDenied = await (transport as unknown as { options: AcpTransportOptions }).options.onRequest!("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "unknown-mcp#3", _meta: { "cognition.ai/permissionRule": "mcp__windline__not_registered" } },
          options: [{ optionId: "allow-unknown", kind: "allow_once" }, { optionId: "reject-unknown", kind: "reject_once" }],
        }) as AcpRecord;
        transport.permissionAnswers.push(unknownDenied);
        update(transport, sessionId, { sessionUpdate: "tool_call_update", toolCallId: "unknown-mcp#3", status: "failed" });

        update(transport, sessionId, { sessionUpdate: "compaction_summary_chunk", compactionId: "compact-1", content: { type: "text", text: "Summary." } });
        update(transport, sessionId, { sessionUpdate: "compaction_update", compactionId: "compact-1", status: "completed" });
        return { stopReason: "end_turn", usage: { inputTokens: 4, outputTokens: 2 } };
      },
    });
    const events: InferenceStreamEvent[] = [];
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({
      workspaceDir: fixture.workspace,
      handoff: {
        version: 1,
        sessionId: "windline-session",
        target: { provider: "windline-devin", model: "swe-2-1-low" },
        entries: [
          { id: "old-1", seq: 1, role: "user", kind: "message", status: "completed", parts: [{ type: "text", text: "Earlier" }], hash: "h1", createdAt: 1 },
          { id: "input-1", seq: 2, role: "user", kind: "message", status: "completed", parts: [{ type: "text", text: "continue" }], hash: "h2", createdAt: 2 },
        ],
        input: { fromEntryId: "input-1" },
        tools: [],
      },
      messages: undefined,
    }), {
      tools: weatherTools(),
      requestApproval: async (request) => { approvals.push(request); return true; },
      onEvent: (event) => events.push(event),
    });

    expect(result).toMatchObject({ reason: "stop", text: "continued" });
    expect(fixture.transport.requests.some((item) => item.method === "session/load")).toBe(true);
    expect(result.text).not.toContain("replayed");
    expect(fixture.transport.permissionAnswers[0]).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    expect(fixture.transport.permissionAnswers[1]).toEqual({ outcome: { outcome: "selected", optionId: "allow-native" } });
    expect(fixture.transport.permissionAnswers[2]).toEqual({ outcome: { outcome: "selected", optionId: "reject-unknown" } });
    expect(approvals).toEqual([{
      prompt: 'Devin requests permission to use read. Input: {"path":"sample.txt"}',
      toolCallId: "native-read#2",
      metadata: { provider: "windline-devin", toolName: "read", nativeTool: "read", permissionRule: "read" },
    }]);
    expect(fixture.transport.configOptions.find((item) => item.id === "mode")?.currentValue).toBe("accept-edits");
    expect(fixture.transport.requests.filter((item) => item.method === "session/set_config_option").some((item) => item.params.configId === "mode")).toBe(false);
    expect(events.some((event) => event.type === "tool_call_start" && event.callId === "mcp_call_tool:0#abc")).toBe(false);
    expect(events.some((event) => event.type === "tool_call_start" && event.callId === "native-list#1" && event.mediation === "native")).toBe(true);
    expect(events.some((event) => event.type === "tool_call_start" && event.callId === "unknown-mcp#3" && event.mediation === "native")).toBe(true);
    expect(result.compactions).toEqual([{
      owner: "harness",
      provider: "windline-devin",
      coversThroughMessageId: "old-1",
      summary: "Summary.",
    }]);
    expect(fixture.bridgeCloses[0]).toBe(1);
    expect(fixture.bridgeAllowlists).toEqual([["get_weather"]]);
    expect(fixture.preparedToolNames[0]).toEqual(["get_weather"]);
  });

  it("rejects native-enabled runs before launch when the host approval callback is missing", async () => {
    const fixture = await makeFixture({ allowNativeTools: true });

    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: fixture.workspace }));

    expect(result.error?.code).toBe("permission_denied");
    expect(result.error?.message).toContain("requestApproval callback");
    expect(fixture.options).toHaveLength(0);
  });

  it("rebuilds once only when session/load reports a missing session and suppresses its replay", async () => {
    const fixture = await makeFixture({ allowNativeTools: true }, { resume: "native-missing", missingLoad: true });
    const events: InferenceStreamEvent[] = [];
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: fixture.workspace }), {
      onEvent: (event) => events.push(event),
      requestApproval: async () => true,
    });

    expect(result).toMatchObject({ reason: "stop", text: "answer" });
    expect(fixture.fallbacks[0]).toBe(1);
    expect(fixture.logs).toEqual(["Native session missing. Starting a new session with handoff history."]);
    expect(fixture.transport.requests.filter((item) => item.method === "session/prompt")).toHaveLength(1);
    expect(fixture.transport.requests.filter((item) => item.method === "session/new")).toHaveLength(1);
    expect(events.some((event) => event.type === "text_delta" && event.text === "replayed")).toBe(false);
    expect(fixture.commits[0]?.id).toBe("native-new");
  });

  it("does not prompt when Devin cannot retain the selected tier", async () => {
    const fixture = await makeFixture({ allowNativeTools: true }, { mismatchModelOption: true });
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: fixture.workspace }), {
      requestApproval: async () => true,
    });
    expect(result.reason).toBe("error");
    expect(result.error?.code).toBe("model_not_found");
    expect(fixture.transport.requests.some((item) => item.method === "session/prompt")).toBe(false);
    expect(fixture.commits).toHaveLength(0);
  });

  it("keeps an already selected same-tier model and tolerates an absent implicit standard speed option", async () => {
    const fixture = await makeFixture({ allowNativeTools: true }, { allowCurrentModelOption: true, noSpeedOption: true });
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: fixture.workspace }), {
      requestApproval: async () => true,
    });
    expect(result.reason).toBe("stop");
    const setCalls = fixture.transport.requests.filter((item) => item.method === "session/set_config_option");
    expect(setCalls.some((item) => item.params.configId === "model")).toBe(false);
    expect(setCalls.some((item) => item.params.configId === "speed")).toBe(false);
  });

  it("does not require or change an ACP mode option", async () => {
    const fixture = await makeFixture({ allowNativeTools: true }, { noModeOption: true });
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: fixture.workspace }), {
      requestApproval: async () => true,
    });

    expect(result.reason).toBe("stop");
    expect(fixture.transport.configOptions.some((item) => item.id === "mode")).toBe(false);
    expect(fixture.transport.requests.filter((item) => item.method === "session/set_config_option").some((item) => item.params.configId === "mode")).toBe(false);
  });

  it("requires native-tool config, request opt-in, and core grant before launching Devin", async () => {
    const notConfigured = await makeFixture({ allowNativeTools: false });
    const configuredResult = await notConfigured.runtime.scope().run({ caller: "plugin:test" }, userRequest());
    expect(configuredResult.error?.code).toBe("permission_denied");
    expect(notConfigured.options).toHaveLength(0);

    const notRequested = await makeFixture({ allowNativeTools: true });
    const requestResult = await notRequested.runtime.scope().run({ caller: "plugin:test" }, userRequest({ allowNativeTools: false }));
    expect(requestResult.error?.code).toBe("permission_denied");
    expect(notRequested.options).toHaveLength(0);

    const noGrant = await makeFixture({ allowNativeTools: true }, {}, "inference.native_tools.use");
    const grantResult = await noGrant.runtime.scope().run({ caller: "plugin:test" }, userRequest());
    expect(grantResult.error?.code).toBe("permission_denied");
    expect(noGrant.options).toHaveLength(0);
  });

  it.each([{ disabledTools: ["read"] }, { minimizeNativeTools: true }])("denies excluded native tools before approval with %j", async config => {
    const fixture = await makeFixture({ allowNativeTools: true, ...config }, {
      prompt: async (transport, sessionId) => {
        update(transport, sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "native-read-disabled",
          rawInput: { path: "private.txt" },
          _meta: { "cognition.ai/inferenceToolName": "read" },
        });
        const response = await (transport as unknown as { options: AcpTransportOptions }).options.onRequest!("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "native-read-disabled", _meta: { "cognition.ai/permissionRule": "read" } },
          options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
        }) as AcpRecord;
        transport.permissionAnswers.push(response);
        return { stopReason: "end_turn" };
      },
    });
    let approvalCount = 0;
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: fixture.workspace }), {
      requestApproval: async () => { approvalCount += 1; return true; },
    });

    expect(result.reason).toBe("stop");
    expect(approvalCount).toBe(0);
    expect(fixture.transport.permissionAnswers[0]).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
  });

  it("hides tools missing from the operator allowlist without rejecting the turn", async () => {
    const fixture = await makeFixture({ allowNativeTools: true, readOnlyTools: [] });
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: fixture.workspace }), {
      tools: weatherTools(),
      requestApproval: async () => true,
    });
    expect(result.reason).toBe("stop");
    expect(fixture.transport.requests.some((item) => item.method === "session/prompt")).toBe(true);
    expect(fixture.transport.requests.find((item) => item.method === "session/new")?.params.mcpServers).toEqual([]);
    expect(fixture.bridgeToolNames).toHaveLength(0);
    expect(fixture.bridgeCloses[0]).toBe(0);
    expect(fixture.preparedToolNames[0]).toEqual([]);
  });

  it("exposes every Windline tool when readOnlyTools is not configured", async () => {
    const fixture = await makeFixture({ allowNativeTools: true });
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: fixture.workspace }), {
      tools: weatherTools(),
      requestApproval: async () => true,
    });

    expect(result.reason).toBe("stop");
    expect(fixture.bridgeToolNames).toEqual([["get_weather"]]);
    expect(fixture.bridgeAllowlists).toEqual([undefined]);
    expect(fixture.preparedToolNames).toEqual([["get_weather"]]);
    expect(fixture.transport.requests.find((item) => item.method === "session/new")?.params.mcpServers).toHaveLength(1);
  });

  it("narrows the configured tool list for the bridge and handoff without broadening startup permissions", async () => {
    const fixture = await makeFixture({ allowNativeTools: true, readOnlyTools: ["get_weather", "read"] });
    const scope = fixture.runtime.scope();
    const run = () => scope.run({ caller: "plugin:test" }, userRequest(), {
      tools: weatherTools(), requestApproval: async () => true,
    });
    fixture.updateConfig({ allowNativeTools: true, readOnlyTools: ["get_weather", "read"], windlineToolAllowlist: "get_weather" });
    expect((await run()).reason).toBe("stop");
    expect(fixture.bridgeAllowlists).toEqual([["get_weather"]]);
    fixture.updateConfig({ allowNativeTools: true, readOnlyTools: ["get_weather", "read"], windlineToolAllowlist: "" });
    expect((await run()).reason).toBe("stop");
    expect(fixture.preparedToolNames).toEqual([["get_weather"], []]);
    expect(fixture.bridgeToolNames).toEqual([["get_weather"]]);
    expect(() => fixture.updateConfig({ allowNativeTools: true, readOnlyTools: ["get_weather", "read"], windlineToolAllowlist: "get_weather\nget_weather" })).toThrow();
  });

  it("keeps native safeguards and the Windline bridge in the minimal profile", async () => {
    const fixture = await makeFixture({ allowNativeTools: true, minimizeNativeTools: true });
    const scope = fixture.runtime.scope();
    const caller = { caller: "plugin:test" };
    const capabilities = await scope.getCapabilities(caller);
    expect(capabilities.canDisableNativeTools).toBe(false);
    expect(capabilities.nativeToolsDisabled).toBe(false);
    expect(capabilities.unmediatedNativeTools.filter(tool => tool.enabledByDefault).map(tool => tool.name)).toEqual([
      "mcp_call_tool", "mcp_list_servers", "mcp_list_tools", "mcp_read_resource", "read_page_content", "skill",
    ]);
    expect((await scope.run(caller, userRequest({ allowNativeTools: false }))).error?.code).toBe("permission_denied");
    expect((await scope.run(caller, userRequest(), { tools: weatherTools(), requestApproval: async () => false })).reason).toBe("stop");
    expect(fixture.bridgeToolNames).toEqual([["get_weather"]]);
  });

  it("lets clients add minimization without removing the operator minimum", async () => {
    const fixture = await makeFixture({ allowNativeTools: true });
    const scope = fixture.runtime.scope();
    for (const value of [false, true, false, undefined]) {
      fixture.updateConfig({ allowNativeTools: true, ...(value === undefined ? {} : { additionalMinimizeNativeTools: value }) });
      const result = await scope.run({ caller: "plugin:test" }, userRequest(), { requestApproval: async () => false });
      expect(result.reason).toBe("stop");
      expect(fixture.options.at(-1)?.args.includes("minimal.json")).toBe(value ?? false);
    }

    const operatorPolicy = await makeFixture({ allowNativeTools: true, minimizeNativeTools: true });
    operatorPolicy.updateConfig({ allowNativeTools: true, minimizeNativeTools: true, additionalMinimizeNativeTools: false });
    const result = await operatorPolicy.runtime.scope().run({ caller: "plugin:test" }, userRequest(), { requestApproval: async () => false });
    expect(result.reason).toBe("stop");
    expect(operatorPolicy.options.at(-1)?.args.includes("minimal.json")).toBe(true);
  });

  it("applies config commits to new runs and leaves an active run on its starting snapshot", async () => {
    let announcePrompt!: () => void;
    let finishPrompt!: () => void;
    const promptStarted = new Promise<void>(resolve => { announcePrompt = resolve; });
    const promptRelease = new Promise<void>(resolve => { finishPrompt = resolve; });
    const fixture = await makeFixture({ allowNativeTools: true }, {
      prompt: async () => {
        announcePrompt();
        await promptRelease;
        return { stopReason: "end_turn" };
      },
    });
    const run = () => fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest(), { requestApproval: async () => true });
    const active = run();
    await promptStarted;

    fixture.updateConfig({ allowNativeTools: true, enabled: false });
    finishPrompt();

    expect((await active).reason).toBe("stop");
    expect((await run()).error?.code).toBe("provider_unavailable");
  });

  it("uses committed handoff and session cache limits on new runs", async () => {
    const fixture = await makeFixture({ allowNativeTools: true });
    fixture.updateConfig({ allowNativeTools: true, handoffTokenCap: 12_288, sessionCacheTtlDays: 7 });
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest(), { requestApproval: async () => true });

    expect(result.reason).toBe("stop");
    expect(fixture.preparation[0]?.config).toEqual({ handoffTokenCap: 12_288, sessionCacheTtlDays: 7 });
  });

  it("reports Devin native tools in the verified default order", async () => {
    const fixture = await makeFixture();
    const capabilities = await fixture.runtime.scope().getCapabilities({ caller: "plugin:test" });
    expect(capabilities.unmediatedNativeTools.map((tool) => tool.name)).toEqual([
      "add_workspace_directory",
      "edit",
      "exec",
      "find_file_by_name",
      "get_output",
      "grep",
      "kill_shell",
      "mcp_call_tool",
      "mcp_list_servers",
      "mcp_list_tools",
      "mcp_read_resource",
      "notebook_edit",
      "notebook_read",
      "read",
      "read_page_content",
      "read_subagent",
      "request_scope",
      "run_subagent",
      "skill",
      "todo_write",
      "web_search",
      "webfetch",
      "write",
      "write_to_process",
    ]);
  });

  it("still validates the full tool registry when every tool is hidden", async () => {
    const fixture = await makeFixture({ allowNativeTools: true, readOnlyTools: [] });
    const result = await fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest(), {
      tools: { list: () => [{ name: "bad name", description: "Invalid", inputSchema: { type: "object" } }], call: async () => ({ content: [] }) },
    });
    expect(result.error?.code).toBe("invalid_request");
    expect(fixture.options).toHaveLength(0);
  });

  it("rejects unsupported output limits and invalid workspaces before spawning Devin", async () => {
    const maxOutputFixture = await makeFixture();
    const outputResult = await maxOutputFixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ maxOutputTokens: 100 }));
    expect(outputResult.error?.code).toBe("invalid_request");
    expect(maxOutputFixture.options).toHaveLength(0);

    const workspaceFixture = await makeFixture();
    const workspaceResult = await workspaceFixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: join(workspaceFixture.root, "missing-workspace") }));
    expect(workspaceResult.error?.code).toBe("invalid_request");
    expect(workspaceFixture.logs).toEqual([expect.stringMatching(/^Inference failed code=invalid_request retryable=false elapsedMs=\d+$/)]);
    expect(workspaceFixture.options).toHaveLength(0);
  });

  it("aborts a prompt and closes the ACP process during unload", async () => {
    const fixture = await makeFixture({ allowNativeTools: true }, { hangPrompt: true });
    const events: InferenceStreamEvent[] = [];
    const run = fixture.runtime.scope().run({ caller: "plugin:test" }, userRequest({ workspaceDir: fixture.workspace }), {
      onEvent: (event) => events.push(event),
      requestApproval: async () => true,
    });
    const transport = await fixture.transportReady;
    await transport.promptStartedPromise;
    await fixture.runtime.close();
    const result = await run;

    expect(result.reason).toBe("cancelled");
    expect(transport.notifications).toContainEqual({ method: "session/cancel", params: { sessionId: "native-new" } });
    expect(transport.closed).toBeGreaterThan(0);
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
  });
});
