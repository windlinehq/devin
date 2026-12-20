import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { InferenceStreamEvent, InferenceToolBridge, InferenceToolSpec, ToolResult } from "@windline/sdk";
import { DevinError } from "./errors.js";
import { compileSchema } from "./validation.js";

type RunEventCallback = (event: InferenceStreamEvent) => void;
type Validator = (value: unknown) => boolean;
type RegisteredTool = { spec: InferenceToolSpec; validate: Validator };

export interface OpenToolBridgeResult {
  server: {
    type: "http";
    name: "windline";
    url: string;
    headers: Array<{ name: string; value: string }>;
  };
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compileValidator(schema: Record<string, unknown>): Validator {
  try {
    return compileSchema(schema);
  } catch {
    throw new DevinError("invalid_request", "A Windline tool has an invalid JSON Schema.");
  }
}

function snapshotTools(
  bridge: InferenceToolBridge,
  readOnlyTools?: readonly string[],
  precompiledValidators?: ReadonlyMap<string, Validator>,
): Map<string, RegisteredTool> {
  let listed: InferenceToolSpec[];
  try {
    listed = bridge.list();
  } catch {
    throw new DevinError("invalid_request", "Windline tool definitions could not be loaded.");
  }

  if (!Array.isArray(listed)) {
    throw new DevinError("invalid_request", "Windline tool definitions must be a list.");
  }

  const tools = new Map<string, RegisteredTool>();
  const names = new Set<string>();
  const allowedNames = readOnlyTools === undefined ? undefined : new Set(readOnlyTools);
  for (const tool of listed) {
    if (!isRecord(tool) || typeof tool.name !== "string") {
      throw new DevinError("invalid_request", "Windline tool names must be unique and use letters, digits, underscores, or hyphens.");
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) || names.has(tool.name)) {
      throw new DevinError("invalid_request", "Windline tool names must be unique and use letters, digits, underscores, or hyphens.");
    }
    names.add(tool.name);
    if (typeof tool.description !== "string" || !isRecord(tool.inputSchema)) {
      throw new DevinError("invalid_request", `Windline tool ${tool.name} must have a description and object JSON Schema.`);
    }

    let spec: InferenceToolSpec;
    try {
      spec = structuredClone({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }) as InferenceToolSpec;
    } catch {
      throw new DevinError("invalid_request", `Windline tool ${tool.name} has a schema that cannot be copied.`);
    }
    const validate = precompiledValidators?.get(spec.name) ?? compileValidator(spec.inputSchema);
    if (allowedNames !== undefined && !allowedNames.has(tool.name)) continue;
    tools.set(spec.name, { spec, validate });
  }
  return tools;
}

function safeEmit(emit: RunEventCallback, event: InferenceStreamEvent): void {
  try {
    emit(event);
  } catch {
    // A callback failure must not break MCP request handling.
  }
}

function cancelledResult(): ToolResult {
  return {
    content: [{ type: "text", text: "The inference turn was cancelled." }],
    isError: true,
    errorCode: "TOOL_RUN_CANCELLED",
    cancelled: true,
  };
}

function failedResult(): ToolResult {
  return {
    content: [{ type: "text", text: "Tool execution failed." }],
    isError: true,
    errorCode: "TOOL_EXECUTION_ERROR",
  };
}

async function callUntilCancelled(
  bridge: InferenceToolBridge,
  callId: string,
  name: string,
  input: unknown,
  signal: AbortSignal,
): Promise<ToolResult> {
  if (signal.aborted) return cancelledResult();

  let resolveCancelled!: (result: ToolResult) => void;
  const cancelled = new Promise<ToolResult>((resolve) => { resolveCancelled = resolve; });
  const onAbort = () => resolveCancelled(cancelledResult());
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();

  try {
    const call = Promise.resolve().then(() => bridge.call(callId, name, input, signal));
    return await Promise.race([call, cancelled]);
  } catch {
    return signal.aborted ? cancelledResult() : failedResult();
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function toMcpResult(result: ToolResult): CallToolResult {
  const content: CallToolResult["content"] = [];
  for (const part of result.content) {
    if (!isRecord(part)) continue;
    if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
      content.push({ type: "image", data: part.data, mimeType: part.mimeType });
    } else if (part.type === "resource" && typeof part.uri === "string") {
      content.push({
        type: "resource",
        resource: {
          uri: part.uri,
          ...(typeof part.mimeType === "string" ? { mimeType: part.mimeType } : {}),
          text: typeof part.text === "string" ? part.text : "",
        },
      });
    } else if (part.type === "text" && typeof part.text === "string") {
      content.push({ type: "text", text: part.text });
    }
  }
  if (!content.length) {
    content.push({ type: "text", text: result.isError ? "Tool execution failed." : "Tool completed." });
  }
  return { content, ...(result.isError || result.cancelled ? { isError: true } : {}) };
}

function respond(res: ServerResponse, status: number, body: string): void {
  if (res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    "cache-control": "no-store",
    "connection": "close",
    "content-length": Buffer.byteLength(body),
    "content-type": "text/plain; charset=utf-8",
  });
  res.end(body);
}

function isLoopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::ffff:127.0.0.1";
}

function hasBearerToken(authorization: string | undefined, token: string): boolean {
  if (!authorization) return false;
  const match = /^Bearer ([A-Za-z0-9]+)$/i.exec(authorization);
  if (!match) return false;
  const supplied = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(token, "utf8");
  return supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected);
}

function listen(server: HttpServer): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Loopback listener did not receive a TCP address."));
        return;
      }
      resolve((address as AddressInfo).port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
}

export async function openToolBridge(
  bridge: InferenceToolBridge,
  signal: AbortSignal,
  emit: RunEventCallback,
  readOnlyTools?: readonly string[],
  precompiledValidators?: ReadonlyMap<string, Validator>,
): Promise<OpenToolBridgeResult> {
  if (signal.aborted) throw new DevinError("cancelled", "Opening the Windline tool bridge was cancelled.");

  const tools = snapshotTools(bridge, readOnlyTools, precompiledValidators);
  const token = randomBytes(32).toString("hex");
  const closeController = new AbortController();
  const activeCalls = new Set<Promise<CallToolResult>>();
  let closing = false;
  let closePromise: Promise<void> | undefined;

  const mcpServer = new Server(
    { name: "windline", version: "0.1.0" },
    { capabilities: { tools: { listChanged: false } } },
  );
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: randomUUID,
    enableJsonResponse: true,
  });
  mcpServer.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...tools.values()].map(({ spec }) => ({
      name: spec.name,
      description: spec.description,
      inputSchema: spec.inputSchema,
      ...(readOnlyTools === undefined ? {} : { annotations: { readOnlyHint: true } }),
    })),
  }));
  mcpServer.setRequestHandler(CallToolRequestSchema, (request, extra) => {
    const pending = (async (): Promise<CallToolResult> => {
      const registered = tools.get(request.params.name);
      if (!registered) {
        return toMcpResult({
          content: [{ type: "text", text: "Tool not found." }],
          isError: true,
          errorCode: "TOOL_NOT_FOUND",
        });
      }

      const { spec, validate } = registered;
      const callId = randomUUID();
      const input: unknown = request.params.arguments ?? {};
      safeEmit(emit, { type: "tool_call_start", callId, name: spec.name, input, mediation: "windline" });

      let result: ToolResult;
      try {
        if (closing || signal.aborted || closeController.signal.aborted || extra.signal.aborted) {
          result = cancelledResult();
        } else if (!validate(input)) {
          result = {
            content: [{ type: "text", text: "Tool arguments do not match the declared schema." }],
            isError: true,
            errorCode: "TOOL_INVALID_INPUT",
          };
        } else {
          const callSignal = AbortSignal.any([signal, closeController.signal, extra.signal]);
          result = await callUntilCancelled(bridge, callId, spec.name, input, callSignal);
        }
      } catch {
        result = signal.aborted || closeController.signal.aborted ? cancelledResult() : failedResult();
      }

      safeEmit(emit, { type: "tool_call_end", callId, name: spec.name, mediation: "windline", result });
      return toMcpResult(result);
    })();
    activeCalls.add(pending);
    return pending.finally(() => activeCalls.delete(pending));
  });

  let expectedHost = "";
  const httpServer = createServer((req, res) => {
    void (async () => {
      if (closing || signal.aborted) {
        respond(res, 503, "Tool bridge closed.");
        return;
      }
      if (!isLoopback(req.socket.remoteAddress)) {
        respond(res, 403, "Forbidden.");
        return;
      }
      if (req.headers.host !== expectedHost) {
        respond(res, 403, "Forbidden.");
        return;
      }
      if (!hasBearerToken(req.headers.authorization, token)) {
        respond(res, 401, "Unauthorized.");
        return;
      }
      let pathname: string;
      try {
        pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      } catch {
        respond(res, 400, "Bad request.");
        return;
      }
      if (pathname !== "/mcp") {
        respond(res, 404, "Not found.");
        return;
      }
      try {
        await transport.handleRequest(req, res);
      } catch {
        respond(res, 500, "MCP request failed.");
      }
    })().catch(() => respond(res, 500, "MCP request failed."));
  });

  try {
    await mcpServer.connect(transport);
    const port = await listen(httpServer);
    expectedHost = `127.0.0.1:${port}`;

    const close = (): Promise<void> => {
      if (closePromise) return closePromise;
      closing = true;
      closeController.abort();
      signal.removeEventListener("abort", onAbort);
      closePromise = (async () => {
        await Promise.allSettled([...activeCalls]);
        const closeHttp = new Promise<void>((resolve) => {
          if (!httpServer.listening) {
            resolve();
            return;
          }
          httpServer.close(() => resolve());
          httpServer.closeAllConnections();
        });
        await Promise.allSettled([mcpServer.close(), closeHttp]);
      })();
      return closePromise;
    };
    const onAbort = () => { void close(); };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      await close();
      throw new DevinError("cancelled", "Opening the Windline tool bridge was cancelled.");
    }

    return {
      server: {
        type: "http",
        name: "windline",
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      },
      close,
    };
  } catch (error) {
    try { await mcpServer.close(); } catch { /* Startup cleanup is best effort. */ }
    if (error instanceof DevinError) throw error;
    throw new DevinError("provider_unavailable", "The Windline tool bridge could not start.", true);
  }
}
