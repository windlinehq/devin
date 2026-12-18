import { afterEach, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startCore } from "@windline/core";

const repoRoot = resolve(import.meta.dir, "..");
const coreRepo = resolve(repoRoot, "../core");
const agentRepo = resolve(repoRoot, "../agent");
const coreCli = join(coreRepo, "bin/windline.ts");
const activeRoots: string[] = [];
const nativeNames = [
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
];

afterEach(async () => {
  for (const root of activeRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

type CliResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean };
type TraceRecord = Record<string, any>;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

async function writeCredentials(pluginDataDir: string, credential = "offline Devin credential fixture\n"): Promise<string> {
  await mkdir(pluginDataDir, { recursive: true, mode: 0o700 });
  await chmod(pluginDataDir, 0o700);
  await mkdir(join(pluginDataDir, "data"), { recursive: true, mode: 0o700 });
  await chmod(join(pluginDataDir, "data"), 0o700);
  const credentialsDir = join(pluginDataDir, "data", "devin");
  await mkdir(credentialsDir, { recursive: true, mode: 0o700 });
  await chmod(credentialsDir, 0o700);
  const credentialsFile = join(credentialsDir, "credentials.toml");
  await writeFile(credentialsFile, credential, { mode: 0o600 });
  await chmod(credentialsFile, 0o600);
  return credentialsFile;
}

async function installPlugin(home: string, name: string, sourceRepo: string, copySources: string[] = ["src"]): Promise<void> {
  const destination = join(home, "plugins", name);
  await mkdir(destination, { recursive: true });
  for (const source of copySources) await cp(join(sourceRepo, source), join(destination, source), { recursive: true });
  const modules = join(sourceRepo, "node_modules");
  await symlink(modules, join(destination, "node_modules"), "dir");
}

async function createOfflineHome(): Promise<{
  root: string;
  home: string;
  workspace: string;
  pluginDataDir: string;
  tracePath: string;
  scenarioPath: string;
  toolLog: string;
  probeOutput: string;
  fakeCli: string;
  fixtureCredential: string;
  dispose(): Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "windline-devin-integration-"));
  activeRoots.push(root);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const pluginDataDir = join(home, "data", "windline-devin");
  const tracePath = join(root, "fake-devin.jsonl");
  const scenarioPath = join(root, "scenario.json");
  const toolLog = join(root, "tools.jsonl");
  const probeOutput = join(root, "provider-capabilities.json");
  const fakeCli = join(root, "devin");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(home, "plugins"), { recursive: true });
  await writeFile(tracePath, "");
  await writeFile(toolLog, "");
  const recallMarker = `windline-${randomBytes(18).toString("hex")}`;
  await writeFile(scenarioPath, JSON.stringify({ recallMarker }));

  await installPlugin(home, "windline-devin", repoRoot, ["windline.json", "src"]);
  await installPlugin(home, "windline-agent", agentRepo, ["windline.json", "src"]);
  const toolsDir = join(home, "plugins", "offline-tools");
  await mkdir(toolsDir, { recursive: true });
  await writeFile(join(toolsDir, "windline.json"), JSON.stringify({
    name: "offline-tools",
    entry: "index.ts",
    provides: ["tools@1"],
  }));
  await cp(join(import.meta.dir, "fixtures", "offline-tools.ts"), join(toolsDir, "index.ts"));
  await symlink(join(repoRoot, "node_modules"), join(toolsDir, "node_modules"), "dir");

  const probeDir = join(home, "plugins", "devin-probe");
  await mkdir(probeDir, { recursive: true });
  await writeFile(join(probeDir, "windline.json"), JSON.stringify({
    name: "devin-probe",
    entry: "probe.ts",
    require: ["inference@1"],
  }));
  await cp(join(import.meta.dir, "fixtures", "provider-probe.ts"), join(probeDir, "probe.ts"));
  await symlink(join(repoRoot, "node_modules"), join(probeDir, "node_modules"), "dir");

  const wrapper = [
    "#!/bin/sh",
    `WINDLINE_DEVIN_TRACE=${shellQuote(tracePath)} WINDLINE_DEVIN_SCENARIO=${shellQuote(scenarioPath)} exec ${shellQuote(process.execPath)} ${shellQuote(join(import.meta.dir, "fixtures", "fake-devin.mjs"))} "$@"`,
    "",
  ].join("\n");
  await writeFile(fakeCli, wrapper);
  await chmod(fakeCli, 0o755);

  await writeFile(join(home, "config.toml"), [
    "[windline-agent]",
    "allowUnmediatedNativeTools = true",
    'exposedTools = ["get_weather"]',
    "",
    "[windline-devin]",
    `devinPath = ${JSON.stringify(fakeCli)}`,
    "allowNativeTools = true",
    "",
  ].join("\n"));
  const fixtureCredential = await writeCredentials(pluginDataDir);

  const core = await startCore({ home, log: () => {} });
  try {
    const service = core.permissions.createUser("devin-integration-agent");
    core.permissions.attachPrincipal("plugin:windline-agent", service.id);
    core.permissions.attachPrincipal("plugin:devin-probe", service.id);
    for (const permission of [
      "agent.projects.read",
      "agent.projects.write",
      "agent.sessions.create",
      "agent.sessions.*",
      "inference.models.read",
      "inference.run",
      "inference.providers.windline-devin.run",
      "inference.native_tools.use",
    ]) {
      core.permissions.grantUserPermission(service.id, permission);
      core.permissions.grantUserPermission("root", permission);
    }
  } finally {
    await core.stop();
  }

  return {
    root,
    home,
    workspace,
    pluginDataDir,
    tracePath,
    scenarioPath,
    toolLog,
    probeOutput,
    fakeCli,
    fixtureCredential,
    async dispose() {
      await rm(root, { recursive: true, force: true });
      const index = activeRoots.indexOf(root);
      if (index >= 0) activeRoots.splice(index, 1);
    },
  };
}

async function runCoreCli(env: Awaited<ReturnType<typeof createOfflineHome>>, args: string[], input?: string): Promise<CliResult> {
  return await new Promise((resolveResult) => {
    const child = spawn(process.execPath, [coreCli, ...args], {
      cwd: agentRepo,
      detached: process.platform !== "win32",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: env.root,
        WINDLINE_HOME: env.home,
        WINDLINE_DEVIN_TOOL_LOG: env.toolLog,
        XDG_DATA_HOME: join(env.root, "host-data"),
        XDG_CONFIG_HOME: join(env.root, "host-config"),
        DEVIN_CREDENTIALS_FILE: join(env.root, "host-credentials.toml"),
        WINDLINE_DEVIN_HOST_SECRET: "host-secret-sentinel-6b9a",
        WINDLINE_HOST_CONFIG_MARKER: "host-config-sentinel-d154",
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
    }, 30_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", () => finish(null));
    child.once("close", (code) => finish(code));
    child.stdin.end(input ?? "");
  });
}

async function runCliOk(env: Awaited<ReturnType<typeof createOfflineHome>>, args: string[], input?: string): Promise<CliResult> {
  const result = await runCoreCli(env, args, input);
  if (result.timedOut) throw new Error(`Core CLI timed out: ${args.slice(0, 4).join(" ")}`);
  if (result.code !== 0) {
    throw new Error(`Core CLI failed: ${args.slice(0, 4).join(" ")} (${result.code}). ${result.stderr.slice(0, 800)}`);
  }
  return result;
}

async function readRecords(path: string): Promise<TraceRecord[]> {
  const contents = await readFile(path, "utf8");
  return contents.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as TraceRecord);
}

async function runCapabilityProbe(env: Awaited<ReturnType<typeof createOfflineHome>>): Promise<Record<string, any>> {
  const core = await startCore({ home: env.home, log: () => {} });
  try {
    const probeUser = core.permissions.getUser("devin-integration-agent");
    if (!probeUser) throw new Error("The integration permission fixture is missing.");
    core.permissions.attachPrincipal("plugin:devin-probe", probeUser.id);
    core.permissions.grantUserPermission(probeUser.id, "inference.models.read");
    await core.runPlugin("devin-probe", [env.probeOutput]);
  } finally {
    await core.stop();
  }
  return JSON.parse(await readFile(env.probeOutput, "utf8")) as Record<string, any>;
}

it("registers windline-devin, isolates Devin, and resumes an Agent CLI session through ACP and HTTP MCP", async () => {
  const env = await createOfflineHome();
  try {
    const capabilities = await runCapabilityProbe(env);
    expect(capabilities).toMatchObject({
      provider: "windline-devin",
      supportsStreaming: true,
      supportsTools: true,
      canDisableNativeTools: false,
      nativeToolsDisabled: false,
    });
    expect(capabilities.unmediatedNativeTools.map((tool: { name: string }) => tool.name)).toEqual(nativeNames);
    expect(capabilities.unmediatedNativeTools.every((tool: { enabledByDefault: boolean }) => tool.enabledByDefault)).toBe(true);
    expect(capabilities.unmediatedNativeTools.filter((tool: { canDisable: boolean }) => !tool.canDisable)
      .map((tool: { name: string }) => tool.name)).toEqual([
        "mcp_call_tool", "mcp_list_servers", "mcp_list_tools", "mcp_read_resource", "read_page_content", "skill",
      ]);

    const models = JSON.parse((await runCliOk(env, ["plugin", "devin", "models", "--json"])).stdout) as Array<Record<string, unknown>>;
    expect(models).toContainEqual(expect.objectContaining({
      provider: "windline-devin",
      id: "swe-2-1-low",
      label: "SWE-2.1 Low",
      supportsTools: true,
      supportsStreaming: true,
      contextWindow: 262144,
      maxOutputTokens: 65536,
    }));

    const status = JSON.parse((await runCliOk(env, ["plugin", "devin", "status", "--json"])).stdout) as Record<string, unknown>;
    expect(status).toMatchObject({ configured: true, credentialAvailable: true, isolatedLogin: true });
    expect((await runCliOk(env, ["plugin", "devin", "login"])).stdout).toContain("Devin login completed.");
    expect((await runCliOk(env, ["plugin", "devin", "logout", "--json"])).stdout).toContain('"loggedOut":true');

    const core = await startCore({ home: env.home, log: () => {} });
    try {
      expect(core.providers("inference@1")).toContain("windline-devin");
      expect(core.plugins.map((plugin) => plugin.manifest.name)).toContain("windline-devin");
    } finally {
      await core.stop();
    }

    const projectResult = await runCliOk(env, [
      "plugin", "agent", "project", "create", "--name", "devin-offline",
      "--workspace", env.workspace, "--provider", "windline-devin", "--model", "swe-2-1-low", "--json",
    ]);
    const project = JSON.parse(projectResult.stdout) as { id: string };
    const sessionResult = await runCliOk(env, [
      "plugin", "agent", "session", "create", "--project", project.id,
      "--title", "Devin ACP integration", "--json",
    ]);
    const session = JSON.parse(sessionResult.stdout) as { id: string };

    const recallMarker = (JSON.parse(await readFile(env.scenarioPath, "utf8")) as { recallMarker: string }).recallMarker;
    const firstPrompt = `Use the Windline get_weather tool for Paris, FR. WINDLINE_OFFLINE_WEATHER_CALL. Remember this exact identifier for my next message: ${recallMarker}. Reply with only ACK.`;
    const sent = await runCliOk(env, [
      "plugin", "agent", "session", "send", session.id, firstPrompt, "--json",
    ], "yes\nno\nyes\n");
    expect(sent.stderr).toContain("fixture.txt");
    expect(sent.stderr).toContain("other.txt");
    expect(sent.stderr).toContain("offline-tools/get_weather");
    const first = JSON.parse(sent.stdout) as Record<string, unknown>;
    expect(first).toMatchObject({ sessionId: session.id, outcome: "completed", text: "ACK" });

    const secondPrompt = "WINDLINE_OFFLINE_RECALL: What exact identifier did I ask you to remember? Reply with only that identifier.";
    const second = JSON.parse((await runCliOk(env, [
      "plugin", "agent", "session", "resume", session.id, "--json",
    ], `${secondPrompt}\n`)).stdout) as Record<string, unknown>;
    expect(second).toMatchObject({ sessionId: session.id, outcome: "completed", text: recallMarker });
    expect(second.text).not.toContain("REPLAY_SUPPRESSED_SENTINEL");

    const records = await readRecords(env.tracePath);
    const launches = records.filter((record) => record.type === "launch");
    const acpLaunches = launches.filter((record) => record.args.includes("acp"));
    expect(acpLaunches).toHaveLength(2);
    for (const launch of acpLaunches) {
      expect(launch.args).toContain("--process-model");
      expect(launch.args).toContain("in-process");
      expect(launch.args).toContain("--model");
      expect(launch.args).toContain("swe-2-1-low");
      expect(launch.args.slice(0, 3)).toEqual(["--permission-mode", "normal", "acp"]);
      expect(launch.env.modeEnvNames).toEqual([]);
      expect(launch.env).toMatchObject({
        home: join(env.pluginDataDir, "home"),
        xdgDataHome: join(env.pluginDataDir, "data"),
        xdgConfigHome: join(env.pluginDataDir, "config"),
        credentialsFileEnv: null,
        hostSecret: null,
        hostConfigMarker: null,
        credentialsMode: 0o600,
      });
    }
    const cliLaunches = launches.filter((record) => !record.args.includes("acp"));
    expect(cliLaunches.some((record) => record.args.slice(0, 2).join(" ") === "auth status")).toBe(true);
    expect(cliLaunches.some((record) => record.args.slice(0, 2).join(" ") === "models list")).toBe(true);
    expect(launches.every((record) =>
      record.env.credentialsFileEnv === null && record.env.hostSecret === null && record.env.hostConfigMarker === null,
    )).toBe(true);
    expect(JSON.stringify(records)).not.toContain("host-secret-sentinel-6b9a");
    expect(JSON.stringify(records)).not.toContain("host-config-sentinel-d154");

    const acpRequests = records.filter((record) => record.type === "acp" && record.direction === "adapter");
    const initialize = acpRequests.find((record) => record.message.method === "initialize");
    expect(initialize?.message.params.protocolVersion).toBe(1);
    const created = acpRequests.filter((record) => record.message.method === "session/new");
    const loaded = acpRequests.filter((record) => record.message.method === "session/load");
    expect(created).toHaveLength(1);
    expect(loaded).toHaveLength(1);
    for (const sessionRequest of [created[0], loaded[0]]) {
      expect(sessionRequest?.message.params.mcpServers).toEqual([
        expect.objectContaining({ type: "http", name: "windline", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) }),
      ]);
      expect(sessionRequest?.message.params.mcpServers[0].headers).toEqual([
        expect.objectContaining({ name: "Authorization", value: "[redacted]" }),
      ]);
    }
    expect(loaded[0]?.message.params.sessionId).toBe("devin-offline-session-01");
    const createResponse = records.find((record) => record.type === "acp" && record.direction === "server" &&
      record.message.id === created[0]?.message.id && record.message.result)?.message.result as Record<string, any> | undefined;
    expect(createResponse?.configOptions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "mode", currentValue: "accept-edits" }),
      expect.objectContaining({ id: "model", currentValue: "swe-2-1-medium" }),
      expect.objectContaining({ id: "thought_level", currentValue: "low" }),
    ]));
    const loadResponse = records.find((record) => record.type === "acp" && record.direction === "server" &&
      record.message.id === loaded[0]?.message.id && record.message.result &&
      !Object.hasOwn(record.message.result, "sessionId"))?.message.result as Record<string, any> | undefined;
    expect(loadResponse?.sessionId).toBeUndefined();
    expect(loadResponse?.configOptions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "model", currentValue: "swe-2-1-medium" }),
      expect.objectContaining({ id: "thought_level", currentValue: "low" }),
      expect.objectContaining({ id: "speed", currentValue: "standard" }),
      expect.objectContaining({ id: "mode", currentValue: "accept-edits" }),
    ]));
    expect(created[0]?.message.params).not.toHaveProperty("mode");
    expect(loaded[0]?.message.params).not.toHaveProperty("mode");
    expect(acpRequests.some((record) => record.message.method === "session/set_mode")).toBe(false);
    expect(acpRequests.filter((record) => record.message.method === "session/set_config_option")
      .every((record) => record.message.params.configId !== "mode")).toBe(true);
    const config = await readFile(join(env.home, "config.toml"), "utf8");
    expect(config).not.toMatch(/^\s*(?:readOnlyTools|mode)\s*=/m);
    const devinConfig = JSON.parse(await readFile(join(env.pluginDataDir, "config", "devin", "config.json"), "utf8"));
    expect(devinConfig.disabled_tools).toEqual([]);
    expect(devinConfig.permissions.ask).toEqual(["read", "edit", "exec", "grep", "glob"]);

    const prompts = records.filter((record) => record.type === "prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]?.sessionId).toBe("devin-offline-session-01");
    expect(prompts[1]?.sessionId).toBe(prompts[0]?.sessionId);
    expect(prompts[0]?.text).toContain(recallMarker);
    expect(prompts[0]?.text).toContain("WINDLINE_OFFLINE_WEATHER_CALL");
    expect(prompts[1]?.text).toContain("WINDLINE_OFFLINE_RECALL");
    expect(prompts[1]?.text).not.toContain(recallMarker);
    expect(prompts[1]?.text).not.toContain("WINDLINE_OFFLINE_WEATHER_CALL");

    const permissionChecks = records.filter((record) => record.type === "permission-check");
    expect(permissionChecks).toHaveLength(1);
    expect(permissionChecks[0]).toMatchObject({
      deniedOption: "reject_once",
      allowedOption: "allow_once",
      toolCallId: "mcp_call_tool:0#offline-42",
    });
    const permissionCalls = records.filter((record) => record.type === "acp" && record.direction === "client" && record.message.method === "session/request_permission");
    expect(permissionCalls).toHaveLength(4);
    expect(permissionCalls.map((record) => record.message.params.toolCall.toolCallId)).toEqual([
      "mcp_call_tool:0#offline-denied",
      "read:fixture.txt",
      "read:other.txt",
      "mcp_call_tool:0#offline-42",
    ]);
    expect(permissionCalls[3]?.message.params.toolCall._meta["cognition.ai/permissionRule"]).toBe("mcp__windline__get_weather");
    expect(records.filter((record) => record.type === "native-permission-check").map((record) => record.selected))
      .toEqual(["allow-native", "reject-native"]);
    const updates = records.filter((record) => record.type === "acp" && record.direction === "client" && record.message.method === "session/update");
    const discovery = updates.find((record) => record.message.params.update?._meta?.["cognition.ai/inferenceToolName"] === "mcp_list_tools");
    expect(discovery?.message.params.update.rawInput).toEqual({ server_name: "windline" });
    const weatherUpdate = updates.find((record) => record.message.params.update?._meta?.["cognition.ai/eventType"] === "mcp_tool_call");
    expect(weatherUpdate?.message.params.update).toMatchObject({
      toolCallId: "mcp_call_tool:0#offline-42",
      _meta: {
        "cognition.ai/toolName": "mcp__windline__get_weather",
        "cognition.ai/inferenceToolName": "mcp__windline__get_weather",
      },
    });
    const toolUpdate = updates.find((record) => record.message.params.update?.sessionUpdate === "tool_call_update" &&
      record.message.params.update.toolCallId === "mcp_call_tool:0#offline-42");
    expect(toolUpdate?.message.params.update.toolCallId).toBe("mcp_call_tool:0#offline-42");

    const mcpRequests = records.filter((record) => record.type === "mcp-http");
    expect(mcpRequests.map((record) => record.method)).toEqual([
      "initialize", "notifications/initialized", "tools/list", "tools/call",
    ]);
    expect(mcpRequests.find((record) => record.method === "tools/list")?.result?.tools).toEqual([
      expect.objectContaining({ name: "get_weather" }),
    ]);
    expect(mcpRequests.find((record) => record.method === "tools/list")?.result?.tools[0]).not.toHaveProperty("annotations");
    expect(mcpRequests.find((record) => record.method === "tools/call")?.request.params).toEqual({
      name: "get_weather",
      arguments: { city: "Paris", country: "FR" },
    });
    const toolCalls = (await readFile(env.toolLog, "utf8")).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({ name: "get_weather", input: { city: "Paris", country: "FR" } });
    expect(cliLaunches.some((record) => record.args.slice(0, 2).join(" ") === "auth login")).toBe(true);
    expect(cliLaunches.some((record) => record.args.slice(0, 2).join(" ") === "auth logout")).toBe(true);
  } finally {
    await env.dispose();
  }
}, 60_000);
