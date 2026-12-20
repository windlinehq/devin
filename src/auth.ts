import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { PluginContext } from "@windline/sdk";
import { minimalExclusions } from "./native.js";
import { DevinError } from "./errors.js";
import type { DevinConfig } from "./config.js";

export type AuthResolution = {
  environment: Record<string, string>;
  fingerprint: string;
  configured: boolean;
  cwd: string;
  executable: string;
  agentConfigPath?: string;
  cleanupProfile?: () => Promise<void>;
};

export type AuthCommand = "login" | "logout";

const PROCESS_MODEL_ARGS = ["--process-model", "in-process"] as const;
const AUTH_STATUS_TIMEOUT_MS = 15_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const LOGOUT_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 1_000;
const MAX_STATUS_OUTPUT_BYTES = 64_000;
const MAX_MODEL_OUTPUT_BYTES = 2_000_000;
const MAX_CREDENTIAL_FILE_BYTES = 1_000_000;

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`));
}

function privateDirectoryError(): DevinError {
  return new DevinError("provider_unavailable", "Devin isolation directories must be private real directories.", true);
}

async function ensureDirectory(path: string, physicalRoot: string): Promise<string> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      throw new DevinError("provider_unavailable", "Could not prepare Devin's isolated directories.", true);
    }
  }

  let stat;
  try {
    stat = await lstat(path);
  } catch {
    throw privateDirectoryError();
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw privateDirectoryError();

  let canonicalPath: string;
  try {
    canonicalPath = await realpath(path);
  } catch {
    throw privateDirectoryError();
  }
  if (!isWithin(physicalRoot, canonicalPath)) throw privateDirectoryError();

  try {
    if ((stat.mode & 0o077) !== 0) {
      await chmod(path, 0o700);
      const afterChmod = await lstat(path);
      if (!afterChmod.isDirectory() || afterChmod.isSymbolicLink()) throw privateDirectoryError();
    }
  } catch (error) {
    if (error instanceof DevinError) throw error;
    throw privateDirectoryError();
  }
  return path;
}

async function prepareDirectories(context: PluginContext) {
  const root = resolve(context.dataDir);
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
  } catch {
    throw new DevinError("provider_unavailable", "Could not prepare Devin's isolated directories.", true);
  }

  let physicalRoot: string;
  try {
    physicalRoot = await realpath(root);
    const rootStat = await lstat(physicalRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw privateDirectoryError();
  } catch (error) {
    if (error instanceof DevinError) throw error;
    throw privateDirectoryError();
  }

  const child = async (base: string, name: string) => ensureDirectory(join(base, name), physicalRoot);
  const [home, data, config, cache, state, runtime, temporary, cwd] = await Promise.all([
    child(root, "home"),
    child(root, "data"),
    child(root, "config"),
    child(root, "cache"),
    child(root, "state"),
    child(root, "runtime"),
    child(root, "tmp"),
    child(root, "work"),
  ]);
  const appData = await child(data, "devin");

  const environment: Record<string, string> = {
    HOME: home,
    XDG_DATA_HOME: data,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_STATE_HOME: state,
    XDG_RUNTIME_DIR: runtime,
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
    NO_COLOR: "1",
  };

  for (const name of ["PATH", "LANG", "LC_ALL", "SYSTEMROOT", "WINDIR", "ComSpec", "PATHEXT"] as const) {
    const value = process.env[name];
    if (value) environment[name] = value;
  }

  return { root, physicalRoot, appData, cwd, environment };
}

async function configureAgent(context: PluginContext, physicalRoot: string, settings: DevinConfig, privateProfile: boolean): Promise<string | undefined> {
  const devinConfigDir = join(resolve(context.dataDir), "config", "devin");
  const configPath = join(devinConfigDir, "config.json");
  let temporaryPath: string | undefined;
  let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await ensureDirectory(devinConfigDir, physicalRoot);
    let existing: Record<string, unknown> = {};
    let existingRaw: string | undefined;
    let existingSafe = false;
    try {
      const stat = await lstat(configPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw privateDirectoryError();
      const modeUnsafe = (stat.mode & 0o077) !== 0;
      if (modeUnsafe) await chmod(configPath, 0o600);
      const raw = await readFile(configPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw privateDirectoryError();
      existing = parsed as Record<string, unknown>;
      existingRaw = raw;
      existingSafe = !modeUnsafe;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
    const oldPermissions = typeof existing.permissions === "object" && existing.permissions !== null && !Array.isArray(existing.permissions)
      ? existing.permissions as Record<string, unknown>
      : {};
    const oldAsk = Array.isArray(oldPermissions.ask) ? oldPermissions.ask.filter((rule): rule is string => typeof rule === "string") : [];
    const config = {
      ...existing,
      ...(settings.minimizeNativeTools ? { subagents_enabled: false } : {}),
      disabled_tools: [...new Set([...(settings.disabledTools ?? []), ...(settings.minimizeNativeTools ? minimalExclusions : [])])],
      // Devin's normal permission mode emits ACP permission requests for
      // operations that need approval. Ask explicitly for the documented
      // built-in tool classes that otherwise run without prompting.
      permissions: { ...oldPermissions, ask: [...new Set([...oldAsk, "read", "edit", "exec", "grep", "glob"])] },
    };
    const desired = `${JSON.stringify(config, null, 2)}\n`;
    // Keep the operator's subagent preference intact when switching back.
    const override = settings.minimizeNativeTools ? join(devinConfigDir, "windline-minimal.json") : undefined;
    if (!privateProfile) {
      const targetPath = override ?? configPath;
      if (targetPath === configPath) {
        if (existingSafe && existingRaw === desired) return undefined;
      } else {
        try {
          const targetStat = await lstat(targetPath);
          if (targetStat.isFile() && !targetStat.isSymbolicLink() && targetStat.nlink === 1 && (targetStat.mode & 0o077) === 0) {
            if ((await readFile(targetPath, "utf8")) === desired) return override;
          }
        } catch {
          // Fall through to atomic write.
        }
      }
    }
    temporaryPath = join(devinConfigDir, `.config-${randomBytes(12).toString("hex")}.tmp`);
    fileHandle = await open(temporaryPath, "wx", 0o600);
    await fileHandle.writeFile(desired, "utf8");
    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = undefined;
    // Concurrent runs may have different tool selections. Give each custom
    // selection its own file for the lifetime of the ACP process.
    if (privateProfile) {
      const profile = join(devinConfigDir, `windline-run-${randomBytes(12).toString("hex")}.json`);
      await rename(temporaryPath, profile);
      temporaryPath = undefined;
      return profile;
    }
    await rename(temporaryPath, override ?? configPath);
    temporaryPath = undefined;
    return override;
  } catch {
    throw new DevinError("provider_unavailable", "Could not write Devin's isolated tool and permission configuration.", true);
  } finally {
    await fileHandle?.close().catch(() => undefined);
    if (temporaryPath) await unlink(temporaryPath).catch(() => undefined);
  }
}

async function configuredCredential(appData: string): Promise<{ configured: boolean; digest: string }> {
  const path = join(appData, "credentials.toml");
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { configured: false, digest: "missing" };
    throw new DevinError("provider_unavailable", "Could not inspect Devin's isolated credentials.", true);
  }

  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CREDENTIAL_FILE_BYTES) {
    throw new DevinError("provider_unavailable", "Devin's isolated credentials file is invalid.", false);
  }
  try {
    const contents = await readFile(path);
    return { configured: contents.byteLength > 0, digest: sha256(contents) };
  } catch {
    throw new DevinError("provider_unavailable", "Could not inspect Devin's isolated credentials.", true);
  }
}

/** Build the only environment Devin subprocesses receive. Host auth, flags, config, and project state are omitted. */
export async function resolveAuth(context: PluginContext, config: DevinConfig, privateProfile = false): Promise<AuthResolution> {
  const directories = await prepareDirectories(context);
  const executable = config.devinPath ?? "devin";
  if (!executable.trim() || /[\u0000-\u001f\u007f]/.test(executable)) {
    throw new DevinError("invalid_request", "devinPath must name a Devin executable.", false);
  }
  const [credential, agentConfigPath] = await Promise.all([
    configuredCredential(directories.appData),
    configureAgent(context, directories.physicalRoot, config, privateProfile),
  ]);
  return {
    environment: directories.environment,
    ...(privateProfile && agentConfigPath ? { cleanupProfile: () => unlink(agentConfigPath) } : {}),
    ...(agentConfigPath ? { agentConfigPath } : {}),
    fingerprint: sha256(`devin-isolated-auth:${credential.digest}`),
    configured: credential.configured,
    cwd: directories.cwd,
    executable,
  };
}

type ProcessResult = { code: number | null; stdout: string; stderr: string };

function runProcess(
  auth: AuthResolution,
  args: readonly string[],
  options: {
    timeoutMs: number;
    maxOutputBytes?: number;
    signal?: AbortSignal;
    inheritStdio?: boolean;
    timeoutMessage: string;
    startMessage: string;
  },
): Promise<ProcessResult> {
  if (options.signal?.aborted) {
    return Promise.reject(new DevinError("cancelled", "The Devin command was cancelled.", false));
  }

  return new Promise<ProcessResult>((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(auth.executable, [...args], {
        cwd: auth.cwd,
        env: auth.environment,
        stdio: options.inheritStdio ? "inherit" : ["ignore", "pipe", "pipe"],
      });
    } catch {
      rejectPromise(new DevinError("provider_unavailable", options.startMessage, true));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let outputTooLarge = false;
    let closed = false;
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const maxOutputBytes = options.maxOutputBytes ?? MAX_STATUS_OUTPUT_BYTES;

    const cleanup = () => {
      if (timeout) clearTimeout(timeout);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
    };
    const terminate = () => {
      if (closed) return;
      try { child.kill("SIGTERM"); } catch { /* The process may already have exited. */ }
      killTimer ??= setTimeout(() => {
        if (!closed) {
          try { child.kill("SIGKILL"); } catch { /* The process may already have exited. */ }
        }
      }, KILL_GRACE_MS);
    };
    const reject = (error: DevinError) => {
      if (settled) return;
      settled = true;
      cleanup();
      terminate();
      rejectPromise(error);
    };
    const consume = (target: "stdout" | "stderr", chunk: Buffer | string) => {
      if (options.inheritStdio || outputTooLarge || settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxOutputBytes) {
        outputTooLarge = true;
        stdoutChunks.length = 0;
        stderrChunks.length = 0;
        reject(new DevinError("provider_error", "Devin returned output that was too large.", false));
        return;
      }
      if (target === "stdout") stdoutChunks.push(buf);
      else stderrChunks.push(buf);
    };
    const onAbort = () => reject(new DevinError("cancelled", "The Devin command was cancelled.", false));

    if (!options.inheritStdio) {
      child.stdout?.on("data", (chunk: Buffer | string) => consume("stdout", chunk));
      child.stderr?.on("data", (chunk: Buffer | string) => consume("stderr", chunk));
    }
    child.once("error", () => {
      closed = true;
      if (killTimer) clearTimeout(killTimer);
      reject(new DevinError("provider_unavailable", options.startMessage, true));
    });
    child.once("close", (code: number | null) => {
      closed = true;
      cleanup();
      if (killTimer) clearTimeout(killTimer);
      if (settled) return;
      if (outputTooLarge) {
        reject(new DevinError("provider_error", "Devin returned output that was too large.", false));
        return;
      }
      settled = true;
      const stdout = stdoutChunks.length === 0 ? "" : Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = stderrChunks.length === 0 ? "" : Buffer.concat(stderrChunks).toString("utf8");
      resolvePromise({ code, stdout, stderr });
    });

    timeout = setTimeout(() => {
      reject(new DevinError("provider_error", options.timeoutMessage, true));
    }, options.timeoutMs);
    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) onAbort();
    }
  });
}

function stripTerminalControls(value: string): string {
  return value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

function authStateFromOutput(value: string): boolean | undefined {
  const text = stripTerminalControls(value).toLowerCase().replace(/\s+/g, " ");
  if (/\bnot logged in\b|\bnot authenticated\b|\bno credentials\b|\bunauthenticated\b/.test(text)) return false;
  if (/\blogged in\b|\bauthenticated\b/.test(text)) return true;
  return undefined;
}

export async function authStatus(
  context: PluginContext,
  config: DevinConfig,
  statusTimeoutMs = AUTH_STATUS_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const auth = await resolveAuth(context, config);
  const result = await runProcess(auth, ["auth", "status", ...PROCESS_MODEL_ARGS], {
    timeoutMs: statusTimeoutMs,
    maxOutputBytes: MAX_STATUS_OUTPUT_BYTES,
    timeoutMessage: "Devin authentication status timed out.",
    startMessage: "Could not start Devin authentication status.",
  });
  const loggedIn = authStateFromOutput(`${result.stdout}\n${result.stderr}`);
  if (loggedIn === undefined || (result.code !== 0 && result.code !== 1) || (result.code !== 0 && loggedIn)) {
    throw new DevinError("provider_error", "Devin authentication status returned an unrecognized result.", false);
  }
  return {
    configured: loggedIn,
    source: loggedIn ? "isolated-home" : "none",
    credentialAvailable: loggedIn,
    isolatedLogin: loggedIn,
  };
}

export async function runAuthCommand(
  context: PluginContext,
  config: DevinConfig,
  command: AuthCommand,
): Promise<void> {
  const auth = await resolveAuth(context, config);
  const result = await runProcess(auth, ["auth", command, ...PROCESS_MODEL_ARGS], {
    timeoutMs: command === "login" ? LOGIN_TIMEOUT_MS : LOGOUT_TIMEOUT_MS,
    inheritStdio: command === "login",
    timeoutMessage: `Devin authentication ${command} timed out.`,
    startMessage: `Could not start Devin authentication ${command}.`,
  });
  if (result.code !== 0) {
    throw new DevinError("provider_error", `Devin authentication ${command} exited unsuccessfully.`, false);
  }
}

/** Internal process runner used by model discovery so it shares auth isolation and lifecycle handling. */
export async function runDevinCommand(
  auth: AuthResolution,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  const result = await runProcess(auth, args, {
    timeoutMs: 30_000,
    maxOutputBytes: MAX_MODEL_OUTPUT_BYTES,
    signal,
    timeoutMessage: "Devin model discovery timed out.",
    startMessage: "Could not start Devin model discovery.",
  });
  if (result.code !== 0) {
    const output = `${result.stdout}\n${result.stderr}`.toLowerCase();
    if (/\bnot logged in\b|\bnot authenticated\b|\bauthentication required\b|\bunauthorized\b/.test(output)) {
      throw new DevinError("auth", "Devin authentication is required. Run `windline plugin devin login`.", false);
    }
    throw new DevinError("provider_error", "Devin model discovery failed.", true);
  }
  return { stdout: result.stdout, stderr: result.stderr };
}
