import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { AcpTransport } from "../src/acp.js";
import { DevinError } from "../src/errors.js";

const transports: AcpTransport[] = [];

afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.close()));
});

function fakeChild() {
  const events = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(events, {
    stdin,
    stdout,
    stderr,
    kill() {
      queueMicrotask(() => child.emit("exit", 0, null));
      return true;
    },
  }) as unknown as ChildProcessWithoutNullStreams;
  return { child, stdin, stdout };
}

function createTransport(options: ConstructorParameters<typeof AcpTransport>[0]) {
  let streams!: ReturnType<typeof fakeChild>;
  const transport = new AcpTransport({
    ...options,
    spawnProcess: () => {
      streams = fakeChild();
      return streams.child;
    },
  });
  transports.push(transport);
  return { transport, get streams() { return streams; } };
}

describe("ACP stdio transport", () => {
  it("writes JSON-RPC requests and resolves matching responses", async () => {
    const { transport, streams } = createTransport({
      executable: "fake-devin",
      args: ["acp"],
      cwd: "/tmp",
      env: {},
    });
    streams.stdin.on("data", (chunk) => {
      const request = JSON.parse(String(chunk).trim()) as { id: number; method: string };
      expect(request.method).toBe("ping");
      streams.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ok: true } })}\n`);
    });

    await expect(transport.request("ping", { value: 1 })).resolves.toEqual({ ok: true });
  });

  it("returns a JSON-RPC error for synchronously rejected client requests", async () => {
    const { transport, streams } = createTransport({
      executable: "fake-devin",
      args: ["acp"],
      cwd: "/tmp",
      env: {},
      onRequest: () => { throw new Error("private details stay local"); },
    });
    const response = new Promise<Record<string, unknown>>((resolve) => {
      streams.stdin.on("data", (chunk) => {
        const parsed = JSON.parse(String(chunk).trim()) as Record<string, unknown>;
        if (parsed.id === "server-request") resolve(parsed);
      });
    });
    streams.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: "server-request",
      method: "session/request_permission",
      params: {},
    })}\n`);

    await expect(response).resolves.toMatchObject({
      jsonrpc: "2.0",
      id: "server-request",
      error: { code: -32601, message: "Request denied." },
    });
  });

  it("sends cancellation to ACP and rejects an aborted request", async () => {
    const { transport, streams } = createTransport({
      executable: "fake-devin",
      args: ["acp"],
      cwd: "/tmp",
      env: {},
    });
    const controller = new AbortController();
    const writes: Array<Record<string, unknown>> = [];
    streams.stdin.on("data", (chunk) => writes.push(JSON.parse(String(chunk).trim()) as Record<string, unknown>));
    const pending = transport.request("session/prompt", {}, { signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(writes).toContainEqual({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 1 } });
  });

  it("handles stdin errors by failing pending requests without an uncaught EPIPE", async () => {
    const { transport, streams } = createTransport({
      executable: "fake-devin",
      args: ["acp"],
      cwd: "/tmp",
      env: {},
    });
    const pending = transport.request("pending");
    streams.stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));

    await expect(pending).rejects.toBeInstanceOf(DevinError);
  });
});
