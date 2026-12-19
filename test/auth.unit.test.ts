import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext } from "@windline/sdk";
import { authStatus, resolveAuth, runAuthCommand } from "../src/auth.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function newRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function context(dataDir: string): PluginContext {
  return { name: "windline-devin", dataDir } as PluginContext;
}

async function writeExecutable(path: string, script: string): Promise<void> {
  await writeFile(path, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  await chmod(path, 0o700);
}

describe("Devin isolated auth", () => {
  it("builds private XDG paths and drops host auth and Devin configuration variables", async () => {
    const root = await newRoot("windline-devin-auth-");
    const dataDir = join(root, "plugin-data");
    const envName = "WINDLINE_DEVIN_HOST_SECRET_TEST";
    const previous = process.env[envName];
    process.env[envName] = "host-secret-sentinel";
    try {
      const auth = await resolveAuth(context(dataDir), {});
      expect(auth.environment.HOME).toBe(join(dataDir, "home"));
      expect(auth.environment.XDG_DATA_HOME).toBe(join(dataDir, "data"));
      expect(auth.environment.XDG_CONFIG_HOME).toBe(join(dataDir, "config"));
      expect(auth.environment.XDG_CACHE_HOME).toBe(join(dataDir, "cache"));
      expect(auth.environment.XDG_STATE_HOME).toBe(join(dataDir, "state"));
      expect(auth.environment.XDG_RUNTIME_DIR).toBe(join(dataDir, "runtime"));
      expect(auth.cwd).toBe(join(dataDir, "work"));
      expect(auth.cwd).not.toBe(process.cwd());
      expect(auth.executable).toBe("devin");
      expect(auth.configured).toBe(false);
      expect(auth.environment[envName]).toBeUndefined();
      expect(auth.environment.DEVIN_CREDENTIALS_FILE).toBeUndefined();
      expect(auth.environment.ANTHROPIC_API_KEY).toBeUndefined();

      for (const path of [auth.environment.HOME, auth.environment.XDG_DATA_HOME, auth.environment.XDG_CONFIG_HOME, auth.environment.XDG_CACHE_HOME, auth.environment.XDG_STATE_HOME, auth.cwd]) {
        const stat = await lstat(path);
        expect(stat.isDirectory()).toBe(true);
        expect(stat.mode & 0o777).toBe(0o700);
      }
    } finally {
      if (previous === undefined) delete process.env[envName];
      else process.env[envName] = previous;
    }
  });

  it("fingerprints isolated credentials without returning their contents", async () => {
    const root = await newRoot("windline-devin-credential-");
    const dataDir = join(root, "plugin-data");
    const credentialsDir = join(dataDir, "data", "devin");
    await mkdir(credentialsDir, { recursive: true, mode: 0o700 });
    await writeFile(join(credentialsDir, "credentials.toml"), "token = 'private-fixture-token'\n", { mode: 0o600 });

    const auth = await resolveAuth(context(dataDir), {});
    expect(auth.configured).toBe(true);
    expect(auth.fingerprint).not.toContain("private-fixture-token");
    expect(auth.environment).not.toHaveProperty("DEVIN_CREDENTIALS_FILE");
  });

  it("writes isolated Devin built-in tool and approval settings", async () => {
    const root = await newRoot("windline-devin-tool-config-");
    const dataDir = join(root, "plugin-data");
    await resolveAuth(context(dataDir), { disabledTools: ["web_search"] });
    const path = join(dataDir, "config", "devin", "config.json");
    const saved = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(saved.disabled_tools).toEqual(["web_search"]);
    expect(saved.permissions).toEqual({ ask: ["read", "edit", "exec", "grep", "glob"] });
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
  });

  it("isolates concurrent custom tool selections from each other and the base profile", async () => {
    const dataDir = await newRoot("windline-devin-custom-");
    await resolveAuth(context(dataDir), {});
    const first = await resolveAuth(context(dataDir), { disabledTools: ["exec"] }, true);
    const second = await resolveAuth(context(dataDir), { disabledTools: ["edit"] }, true);
    expect(JSON.parse(await readFile(first.agentConfigPath!, "utf8")).disabled_tools).toEqual(["exec"]);
    expect(JSON.parse(await readFile(second.agentConfigPath!, "utf8")).disabled_tools).toEqual(["edit"]);
    expect(JSON.parse(await readFile(join(dataDir, "config", "devin", "config.json"), "utf8")).disabled_tools).toEqual([]);
    await first.cleanupProfile!();
    await second.cleanupProfile!();
    await expect(lstat(first.agentConfigPath!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("isolates the minimal profile and preserves extra exclusions on reload", async () => {
    const dataDir = await newRoot("windline-devin-minimal-");
    await resolveAuth(context(dataDir), {});
    const path = join(dataDir, "config", "devin", "config.json");
    const original = await readFile(path, "utf8");
    const auth = await resolveAuth(context(dataDir), { minimizeNativeTools: true, disabledTools: ["exec", "extra"] });
    const saved = JSON.parse(await readFile(auth.agentConfigPath!, "utf8"));
    expect(saved.subagents_enabled).toBe(false);
    expect(saved.disabled_tools).toEqual(expect.arrayContaining(["read", "exec", "edit", "web_search", "extra"]));
    expect(saved.disabled_tools.filter((name: string) => name === "exec")).toHaveLength(1);
    expect(saved.disabled_tools).not.toContain("mcp_call_tool");
    expect((await resolveAuth(context(dataDir), {})).agentConfigPath).toBeUndefined();
    expect(await readFile(path, "utf8")).toBe(original);
  });

  it("preserves unrelated Devin configuration while replacing managed policy atomically", async () => {
    const root = await newRoot("windline-devin-merge-config-");
    const dataDir = join(root, "plugin-data");
    const dir = join(dataDir, "config", "devin");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, "config.json"), JSON.stringify({ theme_mode: "dark", permissions: { allow: ["read"], deny: ["exec"], ask: ["custom"] } }));
    await resolveAuth(context(dataDir), { disabledTools: ["web_search"] });
    const saved = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
    expect(saved).toEqual({
      theme_mode: "dark",
      disabled_tools: ["web_search"],
      permissions: { allow: ["read"], deny: ["exec"], ask: ["custom", "read", "edit", "exec", "grep", "glob"] },
    });
    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("rejects a symlink in the isolated XDG tree", async () => {
    const root = await newRoot("windline-devin-symlink-");
    const dataDir = join(root, "plugin-data");
    const outside = join(root, "outside");
    await mkdir(dataDir, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(dataDir, "home"), "dir");

    await expect(resolveAuth(context(dataDir), {})).rejects.toThrow("isolation directories");
  });

  it("reduces personal Devin auth status output to a safe boolean result", async () => {
    const root = await newRoot("windline-devin-status-");
    const executable = join(root, "fake-devin");
    const argsPath = join(root, "args.txt");
    await writeExecutable(executable, [
      `printf '%s\\n' "$*" > '${argsPath}'`,
      `printf '%s\\n' 'Logged in as private.person@example.test' 'Credentials path: /private/account/data'`,
    ].join("\n"));

    const status = await authStatus(context(join(root, "plugin-data")), { devinPath: executable });
    expect((await readFile(argsPath, "utf8")).trim()).toBe("auth status --process-model in-process");
    expect(status).toEqual({
      configured: true,
      source: "isolated-home",
      credentialAvailable: true,
      isolatedLogin: true,
    });
    expect(JSON.stringify(status)).not.toContain("private.person");
    expect(JSON.stringify(status)).not.toContain("/private/account");
  });

  it("reports an empty isolated profile as signed out", async () => {
    const root = await newRoot("windline-devin-no-auth-");
    const executable = join(root, "fake-devin");
    await writeExecutable(executable, `printf '%s\\n' 'Not logged in.' 'Credentials path: /private/profile'`);

    expect(await authStatus(context(join(root, "plugin-data")), { devinPath: executable })).toMatchObject({
      configured: false,
      source: "none",
      isolatedLogin: false,
    });
  });

  it("always uses in-process mode and discards logout output", async () => {
    const root = await newRoot("windline-devin-logout-");
    const executable = join(root, "fake-devin");
    const argsPath = join(root, "args.txt");
    const cwdPath = join(root, "cwd.txt");
    await writeExecutable(executable, [
      `printf '%s\\n' "$*" > '${argsPath}'`,
      `pwd > '${cwdPath}'`,
      `printf '%s\\n' 'Logged out private.person@example.test'`,
    ].join("\n"));

    const output: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((...values: unknown[]) => output.push(values.map(String).join(" ")));
    try {
      await runAuthCommand(context(join(root, "plugin-data")), { devinPath: executable }, "logout");
      expect((await readFile(argsPath, "utf8")).trim()).toBe("auth logout --process-model in-process");
      expect((await readFile(cwdPath, "utf8")).trim()).toBe(join(root, "plugin-data", "work"));
      expect(output).toEqual([]);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("times out and terminates a hung status process", async () => {
    const root = await newRoot("windline-devin-timeout-");
    const executable = join(root, "fake-devin");
    const pidPath = join(root, "status.pid");
    await writeExecutable(executable, `printf '%s\\n' "$$" > '${pidPath}'\nexec sleep 60`);

    await expect(authStatus(context(join(root, "plugin-data")), { devinPath: executable }, 50)).rejects.toThrow("timed out");
    const childPid = Number(await readFile(pidPath, "utf8"));
    let childStillRunning = true;
    for (let attempt = 0; attempt < 50; attempt++) {
      try { process.kill(childPid, 0); }
      catch { childStillRunning = false; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(childStillRunning).toBe(false);
  });
});
