import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { startCore } from "@windline/core";

const repoRoot = resolve(import.meta.dir, "..");
const coreRepo = resolve(repoRoot, "../core");
const agentRepo = resolve(repoRoot, "../agent");
const coreCli = join(coreRepo, "bin/windline.ts");
const devinPath = Bun.which("devin");
const liveRequested = process.env.WINDLINE_DEVIN_LIVE === "1";
const toolsRequested = process.env.WINDLINE_DEVIN_LIVE_TOOLS === "1";
const credentialsSource = process.env.DEVIN_CREDENTIALS_FILE ?? "";
const cliTimeoutMs = 120_000;
const liveTimeoutMs = 480_000;
const expectedCompactionWarning = 'plugin windline-agent: Inference provider "windline-devin" compacts without exposing boundaries; transcript continuity may be degraded.';
const expectedWeatherTemperature = /(?<![\d.+-])18\s*°?\s*C\b/i;

type CliResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
type LiveHome = { root: string; home: string; workspace: string; pluginDataDir: string; toolLog: string };
const activeRoots: string[] = [];

afterEach(async () => {
  for (const root of activeRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function createLiveHome(includeWeatherTool: boolean): Promise<LiveHome> {
  const root = await mkdtemp(join(tmpdir(), "windline-devin-live-"));
  activeRoots.push(root);
  await chmod(root, 0o700);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const pluginDataDir = join(home, "data", "windline-devin");
  const toolLog = join(root, "windline-tools.jsonl");
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);
  await mkdir(workspace, { mode: 0o700 });
  await mkdir(join(home, "plugins"), { recursive: true, mode: 0o700 });

  const sourceStat = await lstat(credentialsSource);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || sourceStat.size === 0 || sourceStat.size > 1_000_000) {
    throw new Error("DEVIN_CREDENTIALS_FILE must name a nonempty regular credentials file under 1 MB.");
  }
  const credentialsDir = join(pluginDataDir, "data", "devin");
  await mkdir(credentialsDir, { recursive: true, mode: 0o700 });
  for (const directory of [pluginDataDir, join(pluginDataDir, "data"), credentialsDir]) {
    await chmod(directory, 0o700);
  }
  const credentialCopy = join(credentialsDir, "credentials.toml");
  await writeFile(credentialCopy, await readFile(credentialsSource), { mode: 0o600 });
  await chmod(credentialCopy, 0o600);

  const installPlugin = async (name: string, sourceRepo: string, files: string[]) => {
    const destination = join(home, "plugins", name);
    await mkdir(destination, { recursive: true, mode: 0o700 });
    for (const file of files) await cp(join(sourceRepo, file), join(destination, file), { recursive: true });
    await symlink(join(sourceRepo, "node_modules"), join(destination, "node_modules"), "dir");
  };
  await installPlugin("windline-devin", repoRoot, ["windline.json", "src"]);
  await installPlugin("windline-agent", agentRepo, ["windline.json", "src"]);
  await writeFile(toolLog, "", { mode: 0o600 });

  if (includeWeatherTool) {
    const toolsDir = join(home, "plugins", "live-tools");
    await mkdir(toolsDir, { recursive: true, mode: 0o700 });
    await writeFile(join(toolsDir, "windline.json"), JSON.stringify({
      name: "live-tools",
      entry: "index.ts",
      provides: ["tools@1"],
    }));
    await cp(join(import.meta.dir, "fixtures", "offline-tools.ts"), join(toolsDir, "index.ts"));
    await symlink(join(repoRoot, "node_modules"), join(toolsDir, "node_modules"), "dir");
  }

  await writeFile(join(home, "config.toml"), [
    "[windline-agent]",
    "allowUnmediatedNativeTools = true",
    ...(includeWeatherTool ? ['exposedTools = ["get_weather"]'] : []),
    "",
    "[windline-devin]",
    `devinPath = ${JSON.stringify(devinPath)}`,
    "allowNativeTools = true",
    "",
  ].join("\n"), { mode: 0o600 });

  const core = await startCore({ home, log: () => {} });
  try {
    const service = core.permissions.createUser("devin-live-agent");
    core.permissions.attachPrincipal("plugin:windline-agent", service.id);
    const permissions = [
      "agent.projects.read",
      "agent.projects.write",
      "agent.sessions.create",
      "agent.sessions.*",
      "inference.models.read",
      "inference.run",
      "inference.providers.windline-devin.run",
      "inference.native_tools.use",
    ];
    for (const permission of permissions) {
      core.permissions.grantUserPermission(service.id, permission);
      core.permissions.grantUserPermission("root", permission);
    }
  } finally {
    await core.stop();
  }

  return { root, home, workspace, pluginDataDir, toolLog };
}

function runCoreCli(env: LiveHome, args: string[], input: string | { approveWeather: true }, timeoutMs = cliTimeoutMs): Promise<CliResult> {
  return new Promise((resolveResult) => {
    const child = spawn(process.execPath, [coreCli, ...args], {
      cwd: agentRepo,
      detached: process.platform !== "win32",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: env.root,
        WINDLINE_HOME: env.home,
        WINDLINE_DEVIN_TOOL_LOG: env.toolLog,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({ code, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform !== "win32" && child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      } else {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      if (typeof input === "string" || child.stdin.writableEnded || !stderr.endsWith("Approve? [y/N] ")) return;
      const weather = /^Allow live-tools\/get_weather\?\n[^\n]+\nApprove\? \[y\/N\] $/.exec(stderr);
      if (weather) stderr = "";
      child.stdin.end(weather ? "yes\n" : "no\n");
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
    if (typeof input === "string") child.stdin.end(input);
  });
}

async function runCliOk(env: LiveHome, args: string[], input: string | { approveWeather: true } = ""): Promise<CliResult> {
  const result = await runCoreCli(env, args, input);
  const stderr = result.stderr.trim();
  const stderrCategory = stderr.length === 0 ? "empty"
    : stderr === expectedCompactionWarning ? "expected-compaction-warning"
      : "unexpected";
  if (result.timedOut || result.code !== 0 || stderrCategory === "unexpected") {
    throw new Error(`Core CLI failure: exitCode=${result.code ?? "unknown"}, timeout=${result.timedOut}, stderr=${stderrCategory}. Captured output was redacted.`);
  }
  return result;
}

function parseJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error("Core CLI returned invalid JSON. Captured CLI output was redacted.");
  }
}

function coreSessionId(stdout: string): string {
  const value = parseJson<{ id?: string }>(stdout);
  if (typeof value.id !== "string") throw new Error("Core CLI did not return a session id. Captured CLI output was redacted.");
  return value.id;
}

async function nativeSessionId(pluginDataDir: string, sessionId: string): Promise<string> {
  const key = createHash("sha256").update(sessionId, "utf8").digest("hex");
  const value = parseJson<{ nativeSessionId?: string }>(await readFile(join(pluginDataDir, "sessions", `${key}.json`), "utf8"));
  if (typeof value.nativeSessionId !== "string") throw new Error("The Devin session cache did not record its native id.");
  return value.nativeSessionId;
}

function chainMessages(db: Database, sessionId: string, mainChainId: string): Array<Record<string, unknown>> {
  const rows = db.query("SELECT node_id, parent_node_id, chat_message FROM message_nodes WHERE session_id = ? AND node_id = ?");
  const messages: Array<Record<string, unknown>> = [];
  let nodeId: string | null = mainChainId;
  const visited = new Set<string>();
  while (nodeId && !visited.has(nodeId)) {
    visited.add(nodeId);
    const row = rows.get(sessionId, nodeId) as { node_id: string; parent_node_id: string | null; chat_message: string } | null;
    if (!row) break;
    const message = parseJson<Record<string, unknown>>(row.chat_message);
    messages.push(message);
    nodeId = row.parent_node_id;
  }
  return messages.reverse();
}

function verifyStoredSession(
  pluginDataDir: string,
  nativeId: string,
  options: { minimumAssistantMessages?: number; requireNoTools?: boolean } = {},
): { nativeId: string; mode: string; assistantModels: string[] } {
  const dbPath = join(pluginDataDir, "data", "devin", "cli", "sessions.db");
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.query("SELECT id, model, agent_mode, main_chain_id, working_directory FROM sessions WHERE id = ?").all(nativeId) as Array<{
      id: string;
      model: string;
      agent_mode: string;
      main_chain_id: string;
      working_directory: string;
    }>;
    if (rows.length !== 1) throw new Error("Devin did not record exactly one isolated session.");
    const session = rows[0]!;
    if (session.model !== "swe-2-1-low") {
      throw new Error("The isolated Devin session did not persist SWE 2.1 Low.");
    }
    if (typeof session.agent_mode !== "string" || session.agent_mode.length === 0) {
      throw new Error("The isolated Devin session did not persist an agent mode.");
    }
    const workingDirectory = relative(pluginDataDir, session.working_directory);
    if (isAbsolute(workingDirectory) || workingDirectory === ".." || workingDirectory.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
      throw new Error("Devin used a workspace outside its isolated data directory.");
    }
    const messages = chainMessages(db, session.id, session.main_chain_id);
    const assistantMessages = messages.filter((message) => message.role === "assistant");
    const assistantModels = assistantMessages.flatMap((message) => {
      const metadata = message.metadata;
      if (!metadata || typeof metadata !== "object") return [];
      const model = (metadata as Record<string, unknown>).generation_model;
      return typeof model === "string" ? [model] : [];
    });
    if (assistantModels.length < (options.minimumAssistantMessages ?? 2) || assistantModels.some((model) => model !== "swe-2-1-low")) {
      throw new Error("The Devin transcript did not confirm SWE 2.1 Low for each assistant turn.");
    }
    const hasToolCall = assistantMessages.some((message) => Array.isArray(message.tool_calls) && message.tool_calls.length > 0);
    const toolRows = db.query("SELECT COUNT(*) AS count FROM tool_call_state").get() as { count: number };
    const toolMessages = messages.filter((message) => message.role === "tool");
    if (options.requireNoTools !== false && (hasToolCall || toolRows.count !== 0 || toolMessages.length !== 0)) {
      throw new Error("The no-tools Devin transcript contains a tool call.");
    }
    return { nativeId: session.id, mode: session.agent_mode, assistantModels };
  } finally {
    db.close();
  }
}

function safeReply(value: string): string {
  const normalized = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return normalized.length > 100 ? `${normalized.slice(0, 97)}...` : normalized;
}

test.skipIf(!liveRequested)("runs two SWE 2.1 Low turns through Core Agent CLI without native tool calls", async () => {
  let phase = "checking required inputs";
  let env: LiveHome | undefined;
  try {
    if (!credentialsSource) throw new Error("DEVIN_CREDENTIALS_FILE is required.");
    if (!devinPath) throw new Error("The installed Devin CLI is unavailable on PATH.");

    env = await createLiveHome(false);
    phase = "checking the isolated model catalog and login status";
    const models = parseJson<Array<{ id: string }>>((await runCliOk(env, ["plugin", "devin", "models", "--json"])).stdout);
    if (!models.some((model) => model.id === "swe-2-1-low")) throw new Error("SWE 2.1 Low is missing from the Devin catalog.");
    const status = parseJson<Record<string, unknown>>((await runCliOk(env, ["plugin", "devin", "status", "--json"])).stdout);
    if (status.isolatedLogin !== true) throw new Error("The isolated Devin profile is not logged in.");

    phase = "creating a Core Agent project and session";
    const projectText = (await runCliOk(env, [
      "plugin", "agent", "project", "create", "--name", "devin-live-smoke",
      "--workspace", env.workspace, "--provider", "windline-devin", "--model", "swe-2-1-low", "--json",
    ])).stdout;
    const project = parseJson<{ id?: string }>(projectText);
    if (typeof project.id !== "string") throw new Error("Core CLI did not return a project id.");
    const sessionText = (await runCliOk(env, [
      "plugin", "agent", "session", "create", "--project", project.id,
      "--title", "Devin SWE Low live smoke", "--json",
    ])).stdout;
    const sessionId = coreSessionId(sessionText);

    const recallMarker = `windline-${randomBytes(18).toString("hex")}`;
    phase = "sending the first SWE 2.1 Low turn";
    const first = parseJson<{ outcome?: string; text?: string }>((await runCliOk(env, [
      "plugin", "agent", "session", "send", sessionId,
      `Remember this exact identifier for my next message: ${recallMarker}. Reply with only ACK and do not use tools.`, "--json",
    ])).stdout);
    if (first.outcome !== "completed" || first.text?.trim().toUpperCase() !== "ACK") {
      throw new Error("The first Devin turn did not return ACK.");
    }
    const firstNativeId = await nativeSessionId(env.pluginDataDir, sessionId);

    phase = "resuming the same Devin session for exact recall";
    const second = parseJson<{ outcome?: string; text?: string }>((await runCliOk(env, [
      "plugin", "agent", "session", "resume", sessionId, "--json",
    ], "What exact identifier did I ask you to remember? Reply with only that identifier.\n")).stdout);
    if (second.outcome !== "completed" || second.text?.trim() !== recallMarker) {
      throw new Error("The second Devin turn did not recall the exact identifier.");
    }
    const secondNativeId = await nativeSessionId(env.pluginDataDir, sessionId);
    if (firstNativeId !== secondNativeId) throw new Error("Devin resumed a different native session.");

    phase = "checking the isolated Devin database";
    const stored = verifyStoredSession(env.pluginDataDir, firstNativeId);
    if (stored.nativeId !== firstNativeId) throw new Error("The cache id does not match the isolated Devin database.");
    console.log(`Devin live smoke passed: model=swe-2-1-low mode=${stored.mode} turns=2 tools=0 replies=[${safeReply(first.text ?? "")}, ${safeReply(second.text ?? "")}].`);
  } catch (error) {
    const safeDetail = error instanceof Error && error.message.startsWith("Core CLI failure:")
      ? error.message
      : "Captured CLI output was redacted.";
    throw new Error(`Devin live smoke failed during ${phase}. ${safeDetail}`);
  } finally {
    if (env) await rm(env.root, { recursive: true, force: true }).catch(() => undefined);
  }
}, liveTimeoutMs);

test("matches only the exact fixture temperature in Celsius", () => {
  expect(expectedWeatherTemperature.test("Paris: 18 C and clear.")).toBe(true);
  expect(expectedWeatherTemperature.test("Paris: 18°C and clear.")).toBe(true);
  expect(expectedWeatherTemperature.test("Paris: 118 C and clear.")).toBe(false);
  expect(expectedWeatherTemperature.test("Paris: 18.5 C and clear.")).toBe(false);
  expect(expectedWeatherTemperature.test("Paris: -18 C and clear.")).toBe(false);
});

test.skipIf(!liveRequested || !toolsRequested)("invokes the isolated Windline get_weather MCP tool through live Devin", async () => {
  let phase = "checking required inputs";
  let env: LiveHome | undefined;
  try {
    if (!credentialsSource) throw new Error("DEVIN_CREDENTIALS_FILE is required.");
    if (!devinPath) throw new Error("The installed Devin CLI is unavailable on PATH.");
    env = await createLiveHome(true);

    phase = "creating a Core Agent project and session";
    const project = parseJson<{ id?: string }>((await runCliOk(env, [
      "plugin", "agent", "project", "create", "--name", "devin-live-weather",
      "--workspace", env.workspace, "--provider", "windline-devin", "--model", "swe-2-1-low", "--json",
    ])).stdout);
    if (typeof project.id !== "string") throw new Error("Core CLI did not return a project id.");
    const sessionId = coreSessionId((await runCliOk(env, [
      "plugin", "agent", "session", "create", "--project", project.id,
      "--title", "Devin SWE Low live MCP smoke", "--json",
    ])).stdout);

    phase = "calling the Windline MCP tool through Devin";
    const output = parseJson<{ outcome?: string; text?: string }>((await runCliOk(env, [
      "plugin", "agent", "session", "send", sessionId,
      "Use windline MCP get_weather exactly once with city Paris country FR, report the fixture temperature. Do not use any other sources or tools.",
      "--json",
    ], { approveWeather: true })).stdout);
    if (output.outcome !== "completed" || !expectedWeatherTemperature.test(output.text ?? "")) {
      throw new Error("Devin did not report the weather fixture result.");
    }

    phase = "checking the Windline MCP invocation";
    const calls = (await readFile(env.toolLog, "utf8")).split(/\r?\n/).filter(Boolean).map((line) => parseJson<{ name?: string; input?: unknown }>(line));
    const input = calls[0]?.input as Record<string, unknown> | undefined;
    if (calls.length !== 1 || calls[0]?.name !== "get_weather" || input?.city !== "Paris" || input.country !== "FR") {
      throw new Error("The Windline fixture did not receive exactly one Paris weather request.");
    }
    const liveSession = await nativeSessionId(env.pluginDataDir, sessionId);
    const stored = verifyStoredSession(env.pluginDataDir, liveSession, {
      minimumAssistantMessages: 1,
      requireNoTools: false,
    });
    if (stored.assistantModels.length < 1 || stored.assistantModels.some((model) => model !== "swe-2-1-low")) {
      throw new Error("The tool-enabled Devin session did not use SWE 2.1 Low.");
    }
    console.log(`Devin live MCP smoke passed: model=swe-2-1-low mode=${stored.mode} tool=get_weather calls=1.`);
  } catch (error) {
    const safeDetail = error instanceof Error && error.message.startsWith("Core CLI failure:")
      ? error.message
      : "Captured CLI output was redacted.";
    throw new Error(`Devin live MCP smoke failed during ${phase}. ${safeDetail}`);
  } finally {
    if (env) await rm(env.root, { recursive: true, force: true }).catch(() => undefined);
  }
}, liveTimeoutMs);
