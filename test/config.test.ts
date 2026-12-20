import { afterEach, expect, it } from "bun:test";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigHandle, ConfigRecord, InferenceScopeProvider, PluginContext } from "@windline/sdk";
import plugin from "../src/index.js";

const roots: string[] = [];

afterEach(async () => {
  await plugin.unload();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function provider<T extends object>(scope: object): T {
  return new Proxy(Object.create(null), {
    get: (_target, property) => Object.getOwnPropertyDescriptor(scope, property)?.value,
  }) as T;
}

function makeConfigHandle(initial: ConfigRecord) {
  let current = structuredClone(initial);
  const listeners = new Set<(next: ConfigRecord, previous: ConfigRecord) => void | Promise<void>>();
  const config: Partial<ConfigHandle> = {
    get: () => current,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onInvalidate: () => () => undefined,
    invalidate: () => undefined,
    list: async () => [],
    describe: async () => { throw new Error("Config client API is not used by this test."); },
    patch: async () => { throw new Error("Config client API is not used by this test."); },
    action: async () => { throw new Error("Config client API is not used by this test."); },
  };
  return {
    config,
    async commit(next: ConfigRecord) {
      await plugin.config?.validate?.(next);
      const previous = current;
      current = structuredClone(next);
      await Promise.all([...listeners].map(listener => listener(current, previous)));
    },
  };
}

it("uses SDK config snapshots and applies committed editable settings to future runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "windline-devin-config-"));
  roots.push(root);
  const store = makeConfigHandle({ allowNativeTools: true, handoffTokenCap: 24_000, disabledTools: ["write"] });
  const context = {
    name: "windline-devin",
    config: store.config,
    dataDir: join(root, "plugin-data"),
    missingWantedScopes: [],
    permissions: { check: () => ({ allowed: true }) },
    tokens: { verifyDelegation: () => undefined },
    scopes: { providers: () => [], call: async () => undefined, as: () => undefined },
    emit: async () => ({ cancelled: false, cancels: [], errors: [] }),
  } as unknown as PluginContext;

  await plugin.init(context);
  expect(plugin.scopes).toHaveProperty("inference@1");
  expect(plugin.scopes).not.toHaveProperty("settings@1");
  const inference = provider<InferenceScopeProvider>(plugin.scopes!["inference@1"]!);
  const initial = await inference.getCapabilities({ caller: "config-test" });
  expect(initial.unmediatedNativeTools.find(tool => tool.name === "write")?.enabledByDefault).toBe(false);

  await store.commit({
    allowNativeTools: true,
    handoffTokenCap: 12_288,
    disabledTools: ["write"],
    additionalDisabledTools: ["exec"],
    enabled: false,
  });

  const updated = await inference.getCapabilities({ caller: "config-test" });
  expect(updated.unmediatedNativeTools.find(tool => tool.name === "exec")?.enabledByDefault).toBe(false);
  expect(updated.unmediatedNativeTools.find(tool => tool.name === "write")?.enabledByDefault).toBe(false);
  const result = await inference.run({ caller: "config-test" }, {
    model: "swe-2-1-low",
    allowNativeTools: true,
    messages: [{ id: "config-disabled", role: "user", parts: [{ type: "text", text: "hello" }] }],
  });
  expect(result.error?.code).toBe("provider_unavailable");

  await expect(access(join(context.dataDir, "settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("validates client edits against operator restrictions and bounded tool names", async () => {
  const validate = plugin.config!.validate!;
  expect(validate({
    allowNativeTools: true,
    disabledTools: ["write"],
    readOnlyTools: ["get_weather", "read"],
    windlineToolAllowlist: "read\nget_weather",
    additionalDisabledTools: ["exec"],
    handoffTokenCap: 64_000,
    sessionCacheTtlDays: 365,
  })).toBeUndefined();

  expect(() => validate({
    readOnlyTools: ["get_weather"],
    windlineToolAllowlist: "get_weather\nwrite",
  })).toThrow("operator allowlist");
  expect(() => validate({ windlineToolAllowlist: "read\nread" })).toThrow("unique exact tool names");
  expect(() => validate({ additionalDisabledTools: ["mcp_call_tool"] })).toThrow("disableable Devin built-ins");
  expect(() => validate({ handoffTokenCap: 1 })).toThrow("1,024 to 64,000");
});

it("declares only safe editable config fields and the new config permissions", async () => {
  const manifest = JSON.parse(await readFile(join(import.meta.dir, "..", "windline.json"), "utf8")) as {
    provides: string[];
    permissions: string[];
    config: { properties: Record<string, { "x-windline"?: { editable?: boolean } }> };
  };
  const editable = Object.entries(manifest.config.properties)
    .filter(([, schema]) => schema["x-windline"]?.editable === true)
    .map(([key]) => key)
    .sort();

  expect(manifest.provides).toEqual(["inference@1"]);
  expect(manifest.permissions).toContain("config.plugins.windline-devin.read");
  expect(manifest.permissions).toContain("config.plugins.windline-devin.write");
  expect(manifest.permissions.some(permission => permission.startsWith("settings."))).toBe(false);
  expect(editable).toEqual([
    "additionalDisabledTools",
    "additionalMinimizeNativeTools",
    "enabled",
    "handoffTokenCap",
    "sessionCacheTtlDays",
    "windlineToolAllowlist",
  ]);
});
