import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { DevinError, AcpRpcError } from "./errors.js";

export type AcpId = string | number;
export type AcpRecord = Record<string, unknown>;

export type AcpRequestHandler = (method: string, params: AcpRecord) => unknown | Promise<unknown>;
export type AcpNotificationHandler = (method: string, params: AcpRecord) => void;

export type AcpSpawnFactory = (
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] },
) => ChildProcessWithoutNullStreams;

export interface AcpTransportOptions {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onNotification?: AcpNotificationHandler;
  onRequest?: AcpRequestHandler;
  spawnProcess?: AcpSpawnFactory;
  maxLineBytes?: number;
}

export interface AcpRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

type PendingRequest = {
  resolve(value: unknown): void;
  reject(error: unknown): void;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

function isRecord(value: unknown): value is AcpRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requestKey(id: AcpId): string {
  return `${typeof id}:${String(id)}`;
}

function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

/** Minimal ACP v1 JSON-RPC transport over the CLI's stdio stream. */
export class AcpTransport {
  readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: ReadlineInterface;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly exitPromise: Promise<void>;
  private nextId = 1;
  private closed = false;
  private closing = false;
  private exited = false;
  private failure?: unknown;
  private resolveExit!: () => void;

  constructor(private readonly options: AcpTransportOptions) {
    const create = options.spawnProcess ?? spawn as AcpSpawnFactory;
    this.child = create(options.executable, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.exitPromise = new Promise<void>((resolve) => { this.resolveExit = resolve; });

    this.lines.on("line", (line) => this.readLine(line));
    this.lines.on("close", () => {
      if (!this.closing && !this.exited) this.fail(new DevinError("provider_unavailable", "Devin ACP closed its output stream unexpectedly.", true));
    });
    this.child.stderr.resume();
    this.child.stdin.on("error", (error) => this.fail(error));
    this.child.on("error", (error) => this.fail(error));
    this.child.on("exit", () => this.markExited());
    this.child.on("close", () => this.markExited());
  }

  request(method: string, params: AcpRecord = {}, options: AcpRequestOptions = {}): Promise<unknown> {
    if (this.closed || this.closing || this.failure) return Promise.reject(this.failure ?? new DevinError("provider_unavailable", "Devin ACP is closed.", true));
    if (options.signal?.aborted) return Promise.reject(abortError());

    const id = this.nextId++;
    const key = requestKey(id);
    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject, ...(options.signal ? { signal: options.signal } : {}) };
      const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.pending.delete(key);
          this.removePendingListeners(pending);
          this.notify("$/cancel_request", { requestId: id });
          reject(new DevinError("provider_unavailable", "Devin ACP did not answer in time.", true));
        }, timeoutMs);
      }
      if (options.signal) {
        pending.onAbort = () => {
          if (!this.pending.delete(key)) return;
          this.removePendingListeners(pending);
          this.notify("$/cancel_request", { requestId: id });
          reject(abortError());
        };
        options.signal.addEventListener("abort", pending.onAbort, { once: true });
      }
      this.pending.set(key, pending);
      void this.write({ jsonrpc: "2.0", id, method, params }).catch((error) => {
        if (!this.pending.delete(key)) return;
        this.removePendingListeners(pending);
        reject(error);
      });
    });
  }

  notify(method: string, params: AcpRecord = {}): void {
    if (this.closed || this.closing || this.failure) return;
    void this.write({ jsonrpc: "2.0", method, params }).catch((error) => this.fail(error));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    this.lines.close();
    for (const [key, pending] of this.pending) {
      this.pending.delete(key);
      this.removePendingListeners(pending);
      pending.reject(abortError());
    }

    if (!this.exited) {
      try { this.child.kill("SIGTERM"); } catch { /* The process may already have exited. */ }
      await Promise.race([this.exitPromise, new Promise<void>((resolve) => setTimeout(resolve, 750))]);
      if (!this.exited) {
        try { this.child.kill("SIGKILL"); } catch { /* The process may already have exited. */ }
        await Promise.race([this.exitPromise, new Promise<void>((resolve) => setTimeout(resolve, 750))]);
      }
    }
    this.closed = true;
    this.closing = false;
  }

  private async write(message: AcpRecord): Promise<void> {
    if (this.closed || this.closing || this.failure) throw this.failure ?? new DevinError("provider_unavailable", "Devin ACP is closed.", true);
    let serialized: string;
    try {
      serialized = `${JSON.stringify(message)}\n`;
    } catch {
      throw new DevinError("provider_error", "A message could not be encoded for Devin ACP.");
    }
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(serialized, "utf8", (error) => error ? reject(error) : resolve());
    });
  }

  private readLine(line: string): void {
    const maxLineBytes = this.options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    if (line.length * 3 > maxLineBytes && Buffer.byteLength(line, "utf8") > maxLineBytes) {
      this.fail(new DevinError("provider_unavailable", "Devin ACP sent an oversized response.", true));
      try { this.child.kill("SIGTERM"); } catch { /* The process may already have exited. */ }
      return;
    }

    let value: unknown;
    try { value = JSON.parse(line); } catch {
      this.fail(new DevinError("provider_unavailable", "Devin ACP sent malformed JSON-RPC data.", true));
      try { this.child.kill("SIGTERM"); } catch { /* The process may already have exited. */ }
      return;
    }
    if (!isRecord(value) || value.jsonrpc !== "2.0") return;

    if (Object.hasOwn(value, "id") && (Object.hasOwn(value, "result") || Object.hasOwn(value, "error"))) {
      const id = value.id;
      if (typeof id !== "string" && typeof id !== "number") return;
      const key = requestKey(id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      this.removePendingListeners(pending);
      if (isRecord(value.error)) {
        const code = typeof value.error.code === "number" ? value.error.code : -32603;
        const message = typeof value.error.message === "string" ? value.error.message.slice(0, 2_000) : "ACP request failed.";
        pending.reject(new AcpRpcError(code, message, value.error.data));
      } else {
        pending.resolve(value.result);
      }
      return;
    }

    if (typeof value.method !== "string") return;
    const params = isRecord(value.params) ? value.params : {};
    if (Object.hasOwn(value, "id") && (typeof value.id === "number" || typeof value.id === "string")) {
      const id = value.id;
      void Promise.resolve()
        .then(() => {
          if (!this.options.onRequest) throw new Error("ACP method is not implemented.");
          return this.options.onRequest(value.method as string, params);
        })
        .then((result) => this.write({ jsonrpc: "2.0", id, result: result ?? {} }))
        .catch((error) => {
          const code = error instanceof AcpRpcError ? error.code : error instanceof DevinError && error.inferenceError.code === "permission_denied" ? -32001 : -32601;
          void this.write({ jsonrpc: "2.0", id, error: { code, message: error instanceof AcpRpcError ? error.message : "Request denied." } }).catch((writeError) => this.fail(writeError));
        });
      return;
    }

    try { this.options.onNotification?.(value.method, params); } catch { /* Notifications cannot change request settlement. */ }
  }

  private removePendingListeners(pending: PendingRequest): void {
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
  }

  private fail(error: unknown): void {
    if (this.failure || this.closing || this.closed) return;
    this.failure = error instanceof DevinError ? error : new DevinError("provider_unavailable", "The Devin ACP process failed.", true);
    for (const [key, pending] of this.pending) {
      this.pending.delete(key);
      this.removePendingListeners(pending);
      pending.reject(this.failure);
    }
  }

  private markExited(): void {
    if (this.exited) return;
    this.exited = true;
    this.resolveExit();
    if (!this.closing && !this.closed) this.fail(new DevinError("provider_unavailable", "Devin ACP exited unexpectedly.", true));
  }
}
