import {
  createSettingsProvider,
  SETTINGS_EDITABLE_FIELDS,
  SETTINGS_EVENT_SCHEMAS,
  type InferenceScopeProvider,
  type PluginContext,
  type PluginRunInvocation,
  type SettingsItem,
  type SettingsScopeProvider,
} from "@windline/sdk";
import { authStatus, runAuthCommand } from "./auth.js";
import { registerCli } from "./cli.js";
import { DevinRuntime } from "./runtime.js";
import { RuntimeSettingsStore, toolNames, validateSettings } from "./settings-store.js";

const PROVIDER = "windline-devin";
const inferenceEditableFields = {
  "inference@1:RunStart": ["/model", "/effort", "/fast", "/maxOutputTokens"],
} as const;

const inferenceEventSchemas = {
  "inference@1:RunStart": {
    type: "object",
    properties: {
      provider: { type: "string", const: PROVIDER },
      runId: { type: "string" },
      caller: { type: "string", minLength: 1 },
      ownerUserId: { type: "string" },
      model: { type: "string", minLength: 1 },
      effort: { enum: ["low", "medium", "high", "xhigh", "max"] },
      fast: { type: "boolean" },
      maxOutputTokens: { type: "integer", minimum: 1 },
      messageCount: { type: "integer", minimum: 0 },
      hasSystemPrompt: { type: "boolean" },
      hasTools: { type: "boolean" },
      hasOutputSchema: { type: "boolean" },
      allowNativeTools: { type: "boolean" },
    },
    required: ["provider", "caller", "model", "messageCount", "hasSystemPrompt", "hasTools", "hasOutputSchema", "allowNativeTools"],
    additionalProperties: false,
  },
  "inference@1:Compaction": {
    type: "object",
    properties: {
      owner: { type: "string", const: "harness" },
      provider: { type: "string", const: PROVIDER },
      runId: { type: "string" },
      caller: { type: "string", minLength: 1 },
      ownerUserId: { type: "string" },
      coversThroughMessageId: { type: "string", minLength: 1 },
      tokensBefore: { type: "integer", minimum: 0 },
      tokensAfter: { type: "integer", minimum: 0 },
      usage: {
        type: "object",
        properties: {
          inputTokens: { type: "integer", minimum: 0 },
          outputTokens: { type: "integer", minimum: 0 },
          reasoningTokens: { type: "integer", minimum: 0 },
          cacheReadTokens: { type: "integer", minimum: 0 },
          cacheWriteTokens: { type: "integer", minimum: 0 },
          contextTokens: { type: "integer", minimum: 0 },
        },
        required: ["inputTokens", "outputTokens"],
        additionalProperties: false,
      },
    },
    required: ["owner", "provider", "caller", "coversThroughMessageId"],
    additionalProperties: false,
  },
} as const;

const editableFields = { ...SETTINGS_EDITABLE_FIELDS, ...inferenceEditableFields } as const;
const eventSchemas = { ...SETTINGS_EVENT_SCHEMAS, ...inferenceEventSchemas } as const;

const methodNames = ["getCapabilities", "listModels", "run"] as const satisfies ReadonlyArray<keyof InferenceScopeProvider>;
const settingsMethodNames = ["open", "refresh", "change", "save", "discard", "action", "close"] as const satisfies ReadonlyArray<keyof SettingsScopeProvider>;
let runtime: DevinRuntime | undefined;
let settings: ReturnType<typeof createSettingsProvider> | undefined;
let settingsStore: RuntimeSettingsStore | undefined;

const inferenceScope = new Proxy(Object.create(null) as InferenceScopeProvider, {
  ownKeys: () => [...methodNames],
  getOwnPropertyDescriptor(_target, property) {
    if (typeof property !== "string" || !methodNames.includes(property as typeof methodNames[number])) return undefined;
    return {
      configurable: true,
      enumerable: true,
      value: (...args: unknown[]) => {
        if (!runtime) throw new Error("windline-devin has not finished initializing.");
        const implementation = runtime.scope()[property as keyof InferenceScopeProvider] as (...values: unknown[]) => unknown;
        return implementation(...args);
      },
    };
  },
});

const settingsScope = new Proxy(Object.create(null) as SettingsScopeProvider, {
  ownKeys: () => [...settingsMethodNames],
  getOwnPropertyDescriptor(_target, property) {
    if (typeof property !== "string" || !settingsMethodNames.includes(property as typeof settingsMethodNames[number])) return undefined;
    return {
      configurable: true,
      enumerable: true,
      value: (...args: unknown[]) => {
        if (!runtime) throw new Error("windline-devin has not finished initializing.");
        if (!settings) throw new Error("windline-devin settings have not finished initializing.");
        const implementation = settings.scope[property as keyof SettingsScopeProvider] as (...values: unknown[]) => unknown;
        return implementation(...args);
      },
    };
  },
});

function settingsItems(): SettingsItem[] {
  const values = runtime!.settingsValues();
  return [{ kind: "group", id: "runtime", label: "Runtime", items: [
    { kind: "input", id: "handoffTokenCap", label: "Handoff history token cap", description: "Maximum history tokens included in new runs. Clearing restores the startup config or the 16,000-token default.", type: "number", mode: "configured", min: 1_024, max: 64_000, step: 1, unit: "tokens", value: values.handoffTokenCap, default: values.handoffTokenCapDefault },
    { kind: "input", id: "enabled", label: "Accept new inference runs", description: "Disabling rejects new inference calls. Active runs and model discovery continue.", type: "boolean", mode: "live", value: values.enabled, default: true },
    { kind: "input", id: "minimizeNativeTools", label: "Minimize Devin Tools", description: "Disable known built-ins and subagents for new requests. MCP, page reading and skills remain available. Native tool permissions are still required.", type: "boolean", mode: "live", value: values.minimizeNativeTools, default: values.minimizeNativeToolsDefault },
    {
      kind: "input", id: "sessionCacheTtlDays", label: "Session cache lifetime", type: "number",
      mode: "configured", min: 1, max: 365, step: 1, unit: "days",
      description: "Remove expired session cache entries on future handoffs.",
      value: values.sessionCacheTtlDays, default: values.sessionCacheTtlDaysDefault,
    },
  ] }, {
    kind: "group", id: "windline", label: "Windline tools",
    items: [
      {
        kind: "input", id: "restrictWindlineTools", label: "Restrict to read-only tools", type: "boolean", mode: "configured",
        description: "Expose only the listed tools and mark them read-only for Devin. An empty list hides all Windline tools.",
        value: values.restrictWindlineTools, default: values.configured !== undefined,
        ...(values.configured !== undefined ? { disabled: true, disabledReason: "The provider configuration requires an allowlist." } : {}),
      },
      {
        kind: "input", id: "readOnlyTools", label: "Read-only tool names", type: "multiline", mode: "configured",
        description: "Enter one exact Windline name per line. The read-only hint does not enforce read-only access.",
        value: values.selected.join("\n"), default: values.configured?.join("\n") ?? "",
      },
    ],
  }, {
    kind: "group", id: "native", label: "Devin built-ins",
    description: "Choose which built-ins Devin may use. Minimize Devin Tools takes precedence. MCP, page reading and skills remain available.",
    items: values.availableTools.map(name => ({
      kind: "input", type: "boolean", mode: "configured", id: `native.${name}`, label: name,
      value: !values.excluded.includes(name), default: true,
    })),
  }];
}

export default {
  scopes: { "inference@1": inferenceScope, "settings@1": settingsScope },
  editableFields,
  eventSchemas,
  async init(context: PluginContext): Promise<void> {
    const opened = new DevinRuntime();
    await opened.open(context);
    const openedSettingsStore = await RuntimeSettingsStore.open(context.dataDir);
    opened.applySettings(openedSettingsStore.patch());
    runtime = opened;
    settingsStore = openedSettingsStore;
    settings = createSettingsProvider(context, {
      title: "Devin",
      items: settingsItems,
      validate: patch => {
        const issues = validateSettings(patch);
        const { configured } = opened.settingsValues();
        if (configured && typeof patch.readOnlyTools === "string" &&
            toolNames(patch.readOnlyTools).some(name => !configured.includes(name))) {
          issues.push({ inputId: "readOnlyTools", message: "Only names allowed by the provider configuration can be selected." });
        }
        return issues;
      },
      commit: async (patch) => {
        await settingsStore!.apply(patch);
        runtime!.applySettings(patch);
      },
    });
  },
  async unload(): Promise<void> {
    await settings?.dispose();
    settings = undefined;
    settingsStore = undefined;
    await runtime?.close();
    runtime = undefined;
  },
  async run(invocation: PluginRunInvocation): Promise<number> {
    const current = runtime;
    if (!current) {
      console.error("windline-devin has not finished initializing.");
      return 1;
    }
    const { context, args } = invocation;
    const runCli = registerCli(context, {
      status: () => authStatus(context, context.config),
      login: () => runAuthCommand(context, context.config, "login"),
      logout: () => runAuthCommand(context, context.config, "logout"),
      models: () => current.cliModels(),
    });
    return current.login.cli(args, () => runCli(args));
  },
};
