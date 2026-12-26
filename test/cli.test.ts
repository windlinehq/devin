import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliPrompts, ModelInfo, PluginContext, PluginCliHost } from "@windline/sdk";
import { createPluginCliHost } from "@windline/core";
import { runAuthCommand } from "../src/auth.js";
import { registerCli, resolveDevinCliArgs } from "../src/cli.js";

const context = { name: "windline-devin" } as PluginContext;
const model: ModelInfo = {
  provider: "windline-devin",
  id: "swe-2-1-low",
  label: "SWE-2.1\nLow",
  supportsTools: true,
  supportsStreaming: true,
};

const output: { stdout: string[]; stderr: string[] } = { stdout: [], stderr: [] };
let logSpy: ReturnType<typeof spyOn> | undefined;
let errorSpy: ReturnType<typeof spyOn> | undefined;

function capture(): void {
  output.stdout.length = 0;
  output.stderr.length = 0;
  logSpy = spyOn(console, "log").mockImplementation((...values: unknown[]) => {
    output.stdout.push(values.map(String).join(" "));
  });
  errorSpy = spyOn(console, "error").mockImplementation((...values: unknown[]) => {
    output.stderr.push(values.map(String).join(" "));
  });
}

afterEach(() => {
  logSpy?.mockRestore();
  errorSpy?.mockRestore();
  logSpy = undefined;
  errorSpy = undefined;
});

describe("windline-devin CLI", () => {
  it("confirms setup before opening the isolated login and verifies after sign-in", async () => {
    const messages: string[] = [];
    const calls: string[] = [];
    let confirmed = false;
    const prompts: CliPrompts = {
      async select<T extends string>() { return "login" as T; },
      async confirm(_message, initial) { expect(initial).toBe(false); return confirmed; },
      async text() { throw new Error("Unexpected text prompt"); },
      async multiselect() { throw new Error("Unexpected multiselect"); },
      async password() { throw new Error("Unexpected password prompt"); },
    };
    const io = { out: (line: string) => messages.push(line), err: (line: string) => messages.push(line) };
    const cli = createPluginCliHost({ interactive: true, io, prompts });
    const piped = createPluginCliHost({ interactive: false, io, prompts });
    const run = registerCli(context, {
      async status() { calls.push("checked"); return { isolatedLogin: true }; },
      async login() { calls.push("signed in"); },
      async logout() { throw new Error("Unexpected logout"); },
      async models() { throw new Error("Unexpected catalog fetch"); },
    }, async ([command], work) => { calls.push(command!); return work(); });
    const invocation = { userId: "root" };
    expect(await run(["setup", "--help"], cli, invocation)).toBe(0);
    expect(await run(["setup", "--json"], cli, invocation)).toBe(2);
    expect(await run(["setup"], piped, invocation)).toBe(2);
    expect(await run(["setup"], cli, invocation)).toBe(0);
    expect(calls).toEqual([]);
    confirmed = true;
    expect(await run(["setup"], cli, invocation)).toBe(0);
    expect(calls).toEqual(["login", "signed in", "status", "checked"]);
    expect(messages.join("\n")).toContain("windline plugin reload devin");
  });

  it("saves an executable through local setup and leaves sign-in for a separate confirmation", async () => {
    const prompts: CliPrompts = {
      async select<T extends string>() { return "executable" as T; },
      async confirm(_message, initial) { expect(initial).toBe(false); return true; },
      async text() { return process.execPath; },
      async multiselect() { throw new Error("Unexpected multiselect"); },
      async password() { throw new Error("Unexpected password prompt"); },
    };
    const cli = createPluginCliHost({ interactive: true, prompts, io: { out: () => {}, err: () => {} } });
    const pluginContext = { ...context, config: { get: () => ({}) } } as PluginContext;
    const unexpected = async (): Promise<never> => { throw new Error("Unexpected native command"); };
    const run = registerCli(pluginContext, { status: unexpected, login: unexpected, logout: unexpected, models: unexpected });
    expect(await run(["setup"], cli, { userId: "root" })).toBe(1);
    let writes = 0;
    expect(await run(["setup"], cli, { userId: "root", setupConfig: { async patch(input) {
      expect(input).toEqual({ devinPath: Bun.which(process.execPath) });
      writes++;
    } } })).toBe(0);
    expect(writes).toBe(1);
  });

  it("uses injected menu prompts and cancels without running provider actions", async () => {
    const out: string[] = [];
    const prompts: CliPrompts = {
      async select<T extends string>(_message: string, options: readonly { value: T }[]) {
        expect(options.map((option) => String(option.value))).toContain("models");
        return "models" as T;
      },
      async multiselect() { return []; },
      async text() { return ""; },
      async password() { return ""; },
      async confirm() { return false; },
    };
    const cli = createPluginCliHost({ interactive: true, io: { out: (line) => out.push(line), err: () => {} }, prompts });
    expect(await resolveDevinCliArgs([], cli)).toEqual(["models"]);

    let calls = 0;
    const run = registerCli(context, {
      async status() { calls++; return {}; }, async login() { calls++; },
      async logout() { calls++; }, async models() { calls++; return [model]; },
    });
    expect(await run(["models"], cli)).toBe(0);
    expect(calls).toBe(1);
    expect(out.join("\n")).toContain("swe-2-1-low");

    const cancelled = { ...cli, async browseMenu() { return undefined; } } as PluginCliHost;
    expect(await resolveDevinCliArgs([], cancelled)).toBeUndefined();
    expect(calls).toBe(1);
  });

  it("prints help without invoking provider actions", async () => {
    capture();
    let called = false;
    const run = registerCli(context, {
      async status() { called = true; return {}; },
      async login() { called = true; },
      async logout() { called = true; },
      async models() { called = true; return []; },
    });

    expect(await run([])).toBe(0);
    expect(output.stdout.join("\n")).toContain("windline plugin devin login");
    expect(await run(["models", "--help"])).toBe(0);
    expect(output.stdout.at(-1)).toContain("models [--json]");
    expect(called).toBe(false);
    expect(() => registerCli({ name: "other-plugin" } as PluginContext, {
      async status() { return {}; }, async login() {}, async logout() {}, async models() { return []; },
    })).toThrow("cannot register for plugin");
  });

  it("dispatches login, logout, status, and models with human and JSON output", async () => {
    capture();
    const calls: string[] = [];
    const run = registerCli(context, {
      async status() { calls.push("status"); return { configured: true, source: "isolated-home", isolatedLogin: true }; },
      async login() { calls.push("login"); },
      async logout() { calls.push("logout"); },
      async models() { calls.push("models"); return [model]; },
    });

    expect(await run(["status"])).toBe(0);
    expect(output.stdout.at(-1)).toBe("Signed in to the isolated Devin profile.");
    expect(await run(["status", "--json"])).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toEqual({ configured: true, source: "isolated-home", isolatedLogin: true });
    expect(await run(["models"])).toBe(0);
    expect(output.stdout.at(-1)).toBe("swe-2-1-low\tSWE-2.1 Low");
    expect(await run(["models", "--json"])).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toEqual([model]);
    expect(await run(["login"])).toBe(0);
    expect(await run(["logout", "--json"])).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!)).toEqual({ loggedOut: true });
    expect(calls).toEqual(["status", "status", "models", "models", "login", "logout"]);
  });

  it("rejects unsupported arguments and reports action failures", async () => {
    capture();
    const run = registerCli(context, {
      async status() { throw new Error("status failed"); },
      async login() { throw new Error("login failed"); },
      async logout() {},
      async models() { return []; },
    });

    expect(await run(["login", "--json"])).toBe(2);
    expect(output.stderr.at(-1)).toContain("Usage");
    expect(await run(["status", "--verbose"])).toBe(2);
    expect(await run(["unknown"])).toBe(2);
    expect(await run(["status"])).toBe(1);
    expect(output.stderr.at(-1)).toBe("status failed");
    expect(await run(["login"])).toBe(1);
    expect(output.stderr.at(-1)).toBe("login failed");
  });

  it("keeps native logout output out of the plugin's JSON response", async () => {
    capture();
    const root = await mkdtemp(join(tmpdir(), "windline-devin-cli-logout-"));
    try {
      const executable = join(root, "fake-devin");
      await writeFile(executable, "#!/bin/sh\nprintf '%s\\n' 'Logged out private.person@example.test'\n", { mode: 0o700 });
      await chmod(executable, 0o700);
      const pluginContext = { name: "windline-devin", dataDir: join(root, "plugin-data") } as PluginContext;
      const run = registerCli(pluginContext, {
        async status() { return {}; },
        async login() {},
        async logout() { await runAuthCommand(pluginContext, { devinPath: executable }, "logout"); },
        async models() { return []; },
      });

      expect(await run(["logout", "--json"])).toBe(0);
      expect(output.stdout).toEqual(['{"loggedOut":true}']);
      expect(output.stderr).toEqual([]);
      expect(output.stdout.join("\n")).not.toContain("private.person");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
