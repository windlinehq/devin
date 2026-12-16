#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

const tracePath = process.env.WINDLINE_DEVIN_TRACE;
const scenarioPath = process.env.WINDLINE_DEVIN_SCENARIO;
if (!tracePath || !scenarioPath) throw new Error("The fake Devin CLI needs fixture paths.");

function record(value) {
  appendFileSync(tracePath, `${JSON.stringify(value)}\n`);
}

function readScenario() {
  return JSON.parse(readFileSync(scenarioPath, "utf8"));
}

function safeMessage(message) {
  const clone = structuredClone(message);
  const params = clone.params;
  if (params && Array.isArray(params.mcpServers)) {
    params.mcpServers = params.mcpServers.map((server) => ({
      type: server.type,
      name: server.name,
      url: server.url,
      headers: Array.isArray(server.headers) ? server.headers.map(({ name }) => ({ name, value: "[redacted]" })) : [],
    }));
  }
  return clone;
}

function launchRecord(args) {
  const dataHome = process.env.XDG_DATA_HOME;
  const credentialsPath = dataHome ? join(dataHome, "devin", "credentials.toml") : "";
  let credentialsMode;
  if (credentialsPath && existsSync(credentialsPath)) credentialsMode = statSync(credentialsPath).mode & 0o777;
  record({
    type: "launch",
    args,
    env: {
      home: process.env.HOME ?? null,
      xdgDataHome: dataHome ?? null,
      xdgConfigHome: process.env.XDG_CONFIG_HOME ?? null,
      credentialsFileEnv: process.env.DEVIN_CREDENTIALS_FILE ?? null,
      modeEnvNames: Object.keys(process.env).filter((name) => /mode/i.test(name)).sort(),
      hostSecret: process.env.WINDLINE_DEVIN_HOST_SECRET ?? null,
      hostConfigMarker: process.env.WINDLINE_HOST_CONFIG_MARKER ?? null,
      credentialsMode: credentialsMode ?? null,
    },
  });
}

const args = process.argv.slice(2);
launchRecord(args);

if (args[0] === "auth" && args[1] === "status") {
  process.stdout.write("Logged in as offline-fixture@example.invalid\nAccount: Offline fixture\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "login") {
  process.stdout.write("Offline fixture login completed.\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "logout") {
  process.stdout.write("Offline fixture logout completed.\n");
  process.exit(0);
}

if (args[0] === "models" && args[1] === "list") {
  process.stdout.write(`${JSON.stringify({
    families: [{
      family_label: "SWE-2.1",
      family_uid: "swe-2-1",
      slug: "swe-2.1",
      aliases: [],
      variants: [
        {
          model_uid: "swe-2-1-medium",
          label: "SWE-2.1 Medium",
          max_context_tokens: 262144,
          max_output_tokens: 65536,
          cost_tier: "Free",
        },
        {
          model_uid: "swe-2-1",
          label: "SWE-2.1",
          max_context_tokens: 262144,
          max_output_tokens: 65536,
          cost_tier: "Free",
        },
        {
          model_uid: "swe-2-1-low",
          label: "SWE-2.1 Low",
          max_context_tokens: 262144,
          max_output_tokens: 65536,
          cost_tier: "Free",
        },
      ],
    }],
  })}\n`);
  process.exit(0);
}

if (args.includes("acp")) {
  await runAcp(readScenario());
  process.exit(0);
}

process.stderr.write("Unsupported fake Devin CLI invocation.\n");
process.exit(2);

async function runAcp(scenario) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Map();
  let nextRequestId = 1;
  let sessionId = "devin-offline-session-01";
  let currentPrompt = "";
  let mcpServer;
  let mcpSessionId;
  let protocolVersion = "2025-03-26";
  let currentThoughtLevel = "low";

  function send(message, direction = "client") {
    record({ type: "acp", direction, message: safeMessage(message) });
    process.stdout.write(`${JSON.stringify(message)}\n`);
  }

  function sendResponse(id, result) {
    send({ jsonrpc: "2.0", id, result }, "server");
  }

  function configOptions() {
    return [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "swe-2-1-medium",
        options: [{ value: "swe-2-1-medium", name: "SWE-2.1 Medium" }],
      },
      {
        id: "thought_level",
        name: "Thought level",
        type: "select",
        currentValue: currentThoughtLevel,
        options: ["low", "medium", "high", "xhigh"].map((value) => ({ value, name: value })),
      },
      {
        id: "speed",
        name: "Speed",
        type: "select",
        currentValue: "standard",
        options: [{ value: "standard", name: "Standard" }],
      },
      {
        id: "mode",
        name: "Mode",
        type: "select",
        currentValue: "accept-edits",
        options: ["ask", "accept-edits"].map((value) => ({ value, name: value })),
      },
    ];
  }

  function clientRequest(method, params) {
    const id = `fake-client-${nextRequestId++}`;
    const message = { jsonrpc: "2.0", id, method, params };
    send(message);
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  }

  async function emitUpdate(update) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }

  async function mcpCall(method, params) {
    if (!mcpServer || typeof mcpServer.url !== "string") throw new Error("The ACP session did not provide the Windline MCP server.");
    const headers = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...Object.fromEntries((mcpServer.headers ?? []).map(({ name, value }) => [name.toLowerCase(), value])),
      ...(mcpSessionId ? { "mcp-session-id": mcpSessionId } : {}),
      ...(method === "initialize" ? {} : { "mcp-protocol-version": protocolVersion }),
    };
    const response = await fetch(mcpServer.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        ...(method.startsWith("notifications/") ? {} : { id: nextRequestId++ }),
        method,
        params,
      }),
    });
    const receivedSession = response.headers.get("mcp-session-id");
    if (receivedSession) mcpSessionId = receivedSession;
    const body = await response.text();
    let payload;
    if (body.startsWith("event:") || body.includes("\ndata:")) {
      const data = body.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).at(-1);
      payload = data ? JSON.parse(data) : undefined;
    } else {
      payload = body ? JSON.parse(body) : undefined;
    }
    record({
      type: "mcp-http",
      method,
      status: response.status,
      path: new URL(mcpServer.url).pathname,
      request: { method, params },
      result: payload?.result,
      error: payload?.error,
    });
    if (!response.ok || payload?.error) throw new Error(`Offline MCP ${method} failed.`);
    return payload?.result;
  }

  async function runMcpTool() {
    const name = "get_weather";
    const toolCallId = "mcp_call_tool:0#offline-42";
    await emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "mcp_list_tools:0#offline-41",
      title: "Discover tools on windline",
      rawInput: { server_name: "windline" },
      _meta: { "cognition.ai/inferenceToolName": "mcp_list_tools" },
    });

    const initialize = await mcpCall("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "windline-devin-offline-fixture", version: "1.0.0" },
    });
    if (typeof initialize?.protocolVersion === "string") protocolVersion = initialize.protocolVersion;
    await mcpCall("notifications/initialized", {});
    const listed = await mcpCall("tools/list", {});
    const names = Array.isArray(listed?.tools) ? listed.tools.map((tool) => tool.name) : [];
    if (!names.includes(name)) throw new Error("The Windline MCP server did not list get_weather.");
    if (names.length !== 1 || listed.tools[0]?.annotations !== undefined) {
      throw new Error("The Windline MCP server did not expose its ordinary unannotated tool.");
    }

    await emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId,
      title: "Calling exec from windline",
      rawInput: { city: "Paris", country: "FR" },
      _meta: {
        "cognition.ai/toolName": "mcp__windline__get_weather",
        "cognition.ai/eventType": "mcp_tool_call",
        "cognition.ai/inferenceToolName": "mcp__windline__get_weather",
      },
    });

    const denied = await clientRequest("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId: "mcp_call_tool:0#offline-denied",
        _meta: { "cognition.ai/permissionRule": "mcp__windline__not_allowlisted" },
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });
    const deniedOption = denied?.outcome?.optionId ?? denied?.outcome?.outcome;

    for (const [path, expected] of [["fixture.txt", "allow-native"], ["other.txt", "reject-native"]]) {
      const nativeCallId = "read:" + path;
      await emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: nativeCallId,
        title: "Read a file",
        rawInput: { path },
        _meta: { "cognition.ai/inferenceToolName": "read" },
      });
      const reply = await clientRequest("session/request_permission", {
        sessionId,
        toolCall: {
          toolCallId: nativeCallId,
          _meta: { "cognition.ai/permissionRule": "read" },
        },
        options: [
          { optionId: "allow-native", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-native", name: "Reject", kind: "reject_once" },
        ],
      });
      const selected = reply?.outcome?.optionId;
      if (selected !== expected) throw new Error("Unexpected native read decision for " + path);
      await emitUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: nativeCallId,
        status: selected === "allow-native" ? "completed" : "failed",
        content: [{ type: "content", content: [{ type: "text", text: selected }] }],
      });
      record({ type: "native-permission-check", selected, toolCallId: nativeCallId });
    }

    const allowed = await clientRequest("session/request_permission", {
      sessionId,
      toolCall: {
        toolCallId,
        _meta: { "cognition.ai/permissionRule": "mcp__windline__get_weather" },
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });
    const allowedOption = allowed?.outcome?.optionId ?? allowed?.outcome?.outcome;
    if (allowedOption !== "allow_once") throw new Error("Windline did not select the one-time approval for the allowlisted MCP call.");

    const result = await mcpCall("tools/call", {
      name,
      arguments: { city: "Paris", country: "FR" },
    });
    const content = Array.isArray(result?.content) ? result.content : [];
    const text = content.flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
    await emitUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      content: [{ type: "content", content: [{ type: "text", text }] }],
      _meta: { "cognition.ai/inferenceToolName": "mcp__windline__get_weather" },
    });
    record({ type: "permission-check", deniedOption, allowedOption, toolCallId });
  }

  async function onRequest(message) {
    const { id, method, params = {} } = message;
    record({ type: "acp", direction: "adapter", message: safeMessage(message) });
    if (method === "initialize") {
      sendResponse(id, {
        protocolVersion: 1,
        agentInfo: { name: "fake-devin", version: "3000.17.20" },
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } },
      });
      return;
    }
    if (method === "initialized") return;
    if (method === "session/new") {
      sessionId = "devin-offline-session-01";
      mcpServer = Array.isArray(params.mcpServers)
        ? params.mcpServers.find((server) => server?.name === "windline")
        : undefined;
      sendResponse(id, { sessionId, configOptions: configOptions() });
      return;
    }
    if (method === "session/load") {
      sessionId = params.sessionId;
      mcpServer = Array.isArray(params.mcpServers)
        ? params.mcpServers.find((server) => server?.name === "windline")
        : undefined;
      currentThoughtLevel = "low";
      await emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "REPLAY_SUPPRESSED_SENTINEL" },
      });
      await emitUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "replay-suppressed-tool-call",
        title: "This replay notification must be ignored",
        rawInput: {},
        _meta: { "cognition.ai/inferenceToolName": "read" },
      });
      // Devin's load response intentionally has no sessionId.
      sendResponse(id, { configOptions: configOptions() });
      return;
    }
    if (method === "session/set_config_option") {
      if (params.configId === "thought_level") currentThoughtLevel = params.value;
      sendResponse(id, { configOptions: configOptions() });
      return;
    }
    if (method === "session/prompt") {
      if (params.sessionId !== sessionId) throw new Error("Prompt session id changed unexpectedly.");
      currentPrompt = (params.prompt ?? []).flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
      record({ type: "prompt", sessionId, text: currentPrompt });
      let text;
      if (currentPrompt.includes("WINDLINE_OFFLINE_WEATHER_CALL")) await runMcpTool();
      if (currentPrompt.includes("WINDLINE_OFFLINE_RECALL")) {
        text = scenario.recallMarker ?? "missing-offline-recall-marker";
      } else {
        text = "ACK";
      }
      await emitUpdate({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
      sendResponse(id, {
        stopReason: "end_turn",
        usage: { totalTokens: 12, inputTokens: 9, outputTokens: 3 },
        _meta: { "cognition.ai/userMessageId": `offline-user-${nextRequestId}` },
      });
      return;
    }

    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unsupported fake ACP method: ${method}` } }, "server");
  }

  for await (const line of input) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write("The fake Devin ACP client received invalid JSON.\n");
      continue;
    }
    if (message.method) {
      void onRequest(message).catch(() => {
        if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Offline fixture request failed." } }, "server");
        process.stderr.write("The fake Devin ACP request failed.\n");
      });
    } else if (message.id !== undefined && pending.has(message.id)) {
      const wait = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) wait.reject(new Error("The offline ACP permission request failed."));
      else wait.resolve(message.result);
      if (message.result) record({ type: "acp-response", id: message.id, result: message.result });
    }
  }
}
