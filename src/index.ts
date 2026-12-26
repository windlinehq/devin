import type { InferenceScopeProvider, PluginContext, PluginRunInvocation } from "@windline/sdk";
import { authStatus, runAuthCommand } from "./auth.js";
import { registerCli, resolveDevinCliArgs } from "./cli.js";
import { validateDevinConfig, type DevinConfig } from "./config.js";
import { DevinRuntime } from "./runtime.js";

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

const methodNames = ["getCapabilities", "listModels", "run"] as const satisfies ReadonlyArray<keyof InferenceScopeProvider>;
let runtime: DevinRuntime | undefined;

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

export default {
  config: { validate: validateDevinConfig },
  scopes: { "inference@1": inferenceScope },
  editableFields: inferenceEditableFields,
  eventSchemas: inferenceEventSchemas,
  async init(context: PluginContext): Promise<void> {
    const opened = new DevinRuntime();
    await opened.open(context);
    runtime = opened;
  },
  async unload(): Promise<void> {
    await runtime?.close();
    runtime = undefined;
  },
  async run(invocation: PluginRunInvocation): Promise<number> {
    const current = runtime;
    if (!current) {
      console.error("windline-devin has not finished initializing.");
      return 1;
    }
    const { context, args, cli } = invocation;
    const readConfig = () => context.config.get() as DevinConfig;
    const runCli = registerCli(context, {
      status: () => authStatus(context, readConfig()),
      login: () => runAuthCommand(context, readConfig(), "login"),
      logout: () => runAuthCommand(context, readConfig(), "logout"),
      models: () => current.cliModels(),
    }, (args, work) => current.login.cli(args, work));
    let selectedArgs: readonly string[] | undefined;
    try { selectedArgs = await resolveDevinCliArgs(args, cli); }
    catch (error) { return cli?.printError(error) ?? 1; }
    if (!selectedArgs) return 0;
    return current.login.cli(selectedArgs, () => runCli(selectedArgs!, cli, invocation));
  },
};
