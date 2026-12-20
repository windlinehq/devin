import { NativeLogin } from "./native-login.js";
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  CallInfo,
  ConfigRecord,
  InferenceError,
  InferenceRunEndSummary,
  InferenceRunOptions,
  InferenceRunRequest,
  InferenceRunResult,
  InferenceScopeProvider,
  InferenceStreamEvent,
  InferenceToolBridge,
  InferenceToolSpec,
  ModelInfo,
  PluginContext,
  ProviderCapabilities,
  ReasoningEffort,
  TokenUsage,
  ToolResult,
  ToolResultPart,
} from "@windline/sdk";
import { INFERENCE_ERROR_CODES, inferencePermissions } from "@windline/sdk";
import { AcpTransport, type AcpRecord, type AcpRequestHandler, type AcpRequestOptions, type AcpTransportOptions } from "./acp.js";
import { DevinError, isMissingSessionLoad, toInferenceError } from "./errors.js";
import { fetchModels, resolveModel } from "./models.js";
import { OBSERVED_NATIVE_TOOLS, retainedTools } from "./native.js";
import { getDevinRuntimeOptions, validateDevinConfig, type DevinConfig } from "./config.js";
import { prepareTurn } from "./session.js";
import { openToolBridge } from "./tools.js";
import { isObject, readToolSpecs, validateEditableFields, validateRequest } from "./validation.js";
import { resolveAuth } from "./auth.js";

const PROVIDER = "windline-devin";
const MODEL_CACHE_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
const PROMPT_TIMEOUT_MS = 10 * 60_000;
const CANCEL_DRAIN_MS = 1_000;
const EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

type AcpContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type AcpConfigOption = {
  id: string;
  category?: string;
  currentValue?: unknown;
  options?: unknown[];
};
type AcpSessionResult = {
  sessionId: string;
  configOptions: AcpConfigOption[];
};
type ModelCache = { fingerprint: string; expiresAt: number; models: ModelInfo[] };
type NativeCall = { name: string; permissionRule?: string; input: unknown };

function safeCallback(callback: InferenceRunOptions["onEvent"], event: InferenceStreamEvent): void {
  try { callback?.(event); } catch { /* Consumer callbacks cannot change run settlement. */ }
}

function asRecord(value: unknown): AcpRecord {
  return isObject(value) ? value : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function safeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function jsonRecord(value: unknown): string {
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && EFFORTS.includes(value as ReasoningEffort);
}

function messageCount(req: InferenceRunRequest): number {
  return req.handoff?.entries.length ?? req.messages?.length ?? 0;
}

function runEndSummary(result: InferenceRunResult): InferenceRunEndSummary {
  return {
    reason: result.reason,
    ...(result.effortUsed ? { effortUsed: result.effortUsed } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
    ...(result.compactions?.length ? { compactionCount: result.compactions.length } : {}),
    ...(result.error ? {
      error: {
        code: result.error.code,
        retryable: result.error.retryable,
        ...(result.error.retryAfterMs === undefined ? {} : { retryAfterMs: result.error.retryAfterMs }),
      },
    } : {}),
  };
}

function requestData(req: InferenceRunRequest, caller: string, toolSpecs: readonly InferenceToolSpec[]): Record<string, unknown> {
  return {
    provider: PROVIDER,
    ...(req.runId ? { runId: req.runId } : {}),
    caller,
    ...(req.ownerUserId ? { ownerUserId: req.ownerUserId } : {}),
    model: req.model,
    ...(req.effort ? { effort: req.effort } : {}),
    ...(req.fast === undefined ? {} : { fast: req.fast }),
    ...(req.maxOutputTokens === undefined ? {} : { maxOutputTokens: req.maxOutputTokens }),
    messageCount: messageCount(req),
    hasSystemPrompt: Boolean(req.systemPrompt),
    hasTools: toolSpecs.length > 0,
    hasOutputSchema: Boolean(req.outputSchema),
    allowNativeTools: req.allowNativeTools === true,
  };
}

function rpcResponse(value: unknown): AcpRecord {
  if (!isObject(value)) throw new DevinError("provider_error", "Devin returned an invalid ACP response.");
  return value;
}

function configOptions(value: unknown): AcpConfigOption[] {
  if (!Array.isArray(value)) return [];
  return value.filter((option): option is AcpConfigOption => isObject(option) && typeof option.id === "string");
}

function optionByCategory(options: AcpConfigOption[], category: string, id: string): AcpConfigOption {
  const matches = options.filter((option) => option.category === category || option.id === id);
  if (matches.length !== 1) throw new DevinError("provider_error", `Devin did not expose exactly one ${category} option.`);
  return matches[0]!;
}

function optionalOptionByCategory(options: AcpConfigOption[], category: string, id: string): AcpConfigOption | undefined {
  const matches = options.filter((option) => option.category === category || option.id === id);
  if (matches.length > 1) throw new DevinError("provider_error", `Devin exposed ambiguous ${category} options.`);
  return matches[0];
}

function optionAccepts(option: AcpConfigOption, value: string): boolean {
  if (!Array.isArray(option.options)) return false;
  return option.options.some((choice) => choice === value || isObject(choice) && choice.value === value);
}

function optionValue(option: AcpConfigOption): string | undefined {
  return typeof option.currentValue === "string" ? option.currentValue : undefined;
}

function mergeConfigOptions(current: AcpConfigOption[], response: AcpRecord): AcpConfigOption[] {
  const incoming = configOptions(response.configOptions);
  if (incoming.length === 0) return current;
  const byId = new Map(incoming.map((option) => [option.id, option]));
  return current.map((option) => ({ ...option, ...(byId.get(option.id) ?? {}) }))
    .concat(incoming.filter((option) => !current.some((old) => old.id === option.id)));
}

function usageFrom(value: unknown, updateMeta?: AcpRecord): TokenUsage | undefined {
  const raw = asRecord(value);
  const meta = asRecord(raw._meta);
  const supplemental = updateMeta ?? {};
  const supplementalMeta = asRecord(supplemental._meta);
  const inputTokens = safeNumber(raw.inputTokens) ?? safeNumber(meta["cognition.ai/inputTokens"]) ?? safeNumber(supplementalMeta["cognition.ai/inputTokens"]);
  const outputTokens = safeNumber(raw.outputTokens) ?? safeNumber(meta["cognition.ai/outputTokens"]) ?? safeNumber(supplementalMeta["cognition.ai/outputTokens"]);
  const totalTokens = safeNumber(raw.totalTokens);
  const cachedReadTokens = safeNumber(raw.cachedReadTokens) ?? safeNumber(meta["cognition.ai/cachedReadTokens"]);
  const cachedWriteTokens = safeNumber(raw.cachedWriteTokens) ?? safeNumber(meta["cognition.ai/cachedWriteTokens"]);
  const reasoningTokens = safeNumber(raw.thoughtTokens) ?? safeNumber(meta["cognition.ai/thoughtTokens"]);
  const used = safeNumber(supplemental.used) ?? safeNumber(raw.used);
  const contextTokens = used ?? (inputTokens === undefined
    ? undefined
    : inputTokens);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined && contextTokens === undefined) return undefined;
  const output = outputTokens ?? (totalTokens !== undefined && inputTokens !== undefined ? Math.max(0, totalTokens - inputTokens) : 0);
  const input = inputTokens ?? (totalTokens !== undefined ? Math.max(0, totalTokens - output) : 0);
  return {
    inputTokens: input,
    outputTokens: output,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(cachedReadTokens === undefined ? {} : { cacheReadTokens: cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cacheWriteTokens: cachedWriteTokens }),
    ...(contextTokens === undefined ? {} : { contextTokens }),
  };
}

function sameUsage(left: TokenUsage | undefined, right: TokenUsage | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.inputTokens === right.inputTokens
    && left.outputTokens === right.outputTokens
    && left.reasoningTokens === right.reasoningTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens
    && left.contextTokens === right.contextTokens
    && left.contextWindow === right.contextWindow;
}

function safePromptContent(value: unknown): AcpContent[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? [{ type: "text", text: value }] : undefined;
  if (!raw || raw.length === 0) throw new DevinError("invalid_request", "The prepared Devin prompt is empty.");
  const content: AcpContent[] = [];
  for (const part of raw) {
    if (!isObject(part)) throw new DevinError("invalid_request", "The prepared Devin prompt contains an unsupported content block.");
    if (part.type === "text" && typeof part.text === "string") {
      content.push({ type: "text", text: part.text });
    } else if (part.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string") {
      content.push({ type: "image", data: part.data, mimeType: part.mimeType });
    } else {
      throw new DevinError("invalid_request", "Devin ACP supports only text and image prompt content.");
    }
  }

  // Devin interprets a slash command when it starts the incoming prompt. Keep
  // Windline input in ordinary user-message text even on a warm session.
  for (const [index, part] of content.entries()) {
    if (part.type === "text" && /^\s*\/[A-Za-z][A-Za-z0-9_-]*(?:\s|$)/.test(part.text)) {
      content[index] = { type: "text", text: `User message:\n${part.text}` };
    }
  }
  return content;
}

function metadata(value: unknown): AcpRecord {
  return asRecord(asRecord(value)._meta);
}

function toolInput(value: unknown): unknown {
  const record = asRecord(value);
  return record.rawInput ?? record.input ?? {};
}

function permissionResponse(params: AcpRecord, allow: boolean): AcpRecord {
  const options = Array.isArray(params.options) ? params.options.filter(isObject) : [];
  const kind = allow ? "allow_once" : "reject_once";
  const selected = options.find((option) => option.kind === kind && typeof option.optionId === "string");
  if (selected && typeof selected.optionId === "string") {
    return { outcome: { outcome: "selected", optionId: selected.optionId } };
  }
  return { outcome: "cancelled" };
}

function toolResultParts(update: AcpRecord): ToolResultPart[] {
  const parts: ToolResultPart[] = [];
  const append = (value: unknown): void => {
    if (typeof value === "string" && value) parts.push({ type: "text", text: value });
  };
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!isObject(item)) continue;
      if (item.type === "content" && isObject(item.content)) {
        if (item.content.type === "text" && typeof item.content.text === "string") append(item.content.text);
        else if (item.content.type === "image" && typeof item.content.data === "string" && typeof item.content.mimeType === "string") {
          parts.push({ type: "image", data: item.content.data, mimeType: item.content.mimeType });
        }
      } else if (item.type === "diff") {
        append([item.path, item.oldText, item.newText].filter((value) => typeof value === "string").join("\n"));
      } else if (item.type === "terminal") {
        append(`Terminal ${String(item.terminalId ?? "")}`.trim());
      }
    }
  }
  if (parts.length === 0 && update.rawOutput !== undefined) append(typeof update.rawOutput === "string" ? update.rawOutput : jsonRecord(update.rawOutput));
  return parts.length ? parts : [{ type: "text", text: "" }];
}

export interface DevinSessionTransport {
  request(method: string, params?: AcpRecord, options?: AcpRequestOptions): Promise<unknown>;
  notify?(method: string, params?: AcpRecord): void;
  close(): Promise<void>;
}

type RuntimeDependencies = {
  resolveAuth: typeof resolveAuth;
  fetchModels: typeof fetchModels;
  resolveModel: typeof resolveModel;
  prepareTurn: typeof prepareTurn;
  openToolBridge: (
    bridge: InferenceToolBridge,
    signal: AbortSignal,
    emit: (event: InferenceStreamEvent) => void,
    readOnlyTools?: readonly string[],
    precompiledValidators?: ReadonlyMap<string, (value: unknown) => boolean>,
  ) => ReturnType<typeof openToolBridge>;
  transportFactory: (options: AcpTransportOptions) => DevinSessionTransport;
};

export type DevinRuntimeDependencies = Partial<RuntimeDependencies>;

export class DevinRuntime {
  login!: NativeLogin;
  private context?: PluginContext;
  private config: DevinConfig = {};
  private removeConfigListener?: () => void;
  private closed = false;
  private modelCache?: ModelCache;
  private scopeProvider?: InferenceScopeProvider;
  private readonly inFlightModels = new Map<string, {
    promise: Promise<ModelInfo[]>;
    controller: AbortController;
    waiters: number;
  }>();
  private readonly controllers = new Set<AbortController>();
  private readonly transports = new Set<DevinSessionTransport>();
  private readonly activeRuns = new Set<Promise<InferenceRunResult>>();
  private readonly dependencies: RuntimeDependencies;

  constructor(dependencies: DevinRuntimeDependencies = {}) {
    this.dependencies = {
      resolveAuth,
      fetchModels,
      resolveModel,
      prepareTurn,
      openToolBridge,
      transportFactory: (options) => new AcpTransport(options),
      ...dependencies,
    };
  }

  async open(context: PluginContext): Promise<void> {
    this.context = context;
    this.login = new NativeLogin(context, ["data", "devin", "credentials.toml"], false);
    this.replaceConfig(context.config.get());
    this.removeConfigListener = context.config.onChange((next) => this.replaceConfig(next));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.removeConfigListener?.();
    this.removeConfigListener = undefined;
    this.modelCache = undefined;
    for (const entry of this.inFlightModels.values()) entry.controller.abort();
    this.inFlightModels.clear();
    const activeRuns = [...this.activeRuns];
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled([...this.transports].map((transport) => transport.close()));
    if (activeRuns.length > 0) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(activeRuns),
        new Promise<void>((resolve) => { timeout = setTimeout(resolve, 1_500); }),
      ]);
      if (timeout) clearTimeout(timeout);
    }
  }

  private warn(message: string): void {
    try { this.context?.log(message); } catch { /* Diagnostics must not interrupt a run. */ }
  }

  scope(): InferenceScopeProvider {
    return this.scopeProvider ??= {
      getCapabilities: (call) => this.getCapabilities(call),
      listModels: (call) => this.listModels(call),
      run: (call, req, options) => this.run(call, req, options),
    };
  }

  async cliModels(): Promise<ModelInfo[]> {
    this.requireReady();
    const config = this.config;
    const settings = getDevinRuntimeOptions(config);
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      const auth = await this.dependencies.resolveAuth(this.context!, { ...config, minimizeNativeTools: settings.minimizeNativeTools, disabledTools: settings.disabledTools, readOnlyTools: settings.readOnlyTools });
      const models = await this.getModels(auth, controller.signal);
      return models.map((model) => structuredClone(model));
    } finally {
      this.controllers.delete(controller);
    }
  }

  private replaceConfig(values: ConfigRecord): void {
    validateDevinConfig(values);
    this.config = structuredClone(values) as DevinConfig;
  }

  private requireReady(): void {
    if (!this.context || this.closed) throw new DevinError("provider_unavailable", "windline-devin is not available.", true);
  }

  private requirePermission(call: CallInfo, permission: string, delegation?: string): void {
    if (delegation) {
      try { this.context!.tokens.verifyDelegation(delegation, { expectedPlugin: this.context!.name }); }
      catch { throw new DevinError("permission_denied", "The inference delegation is invalid for this provider."); }
    }
    const result = delegation
      ? this.context!.permissions.check({ permission, delegation, caller: call.caller })
      : this.context!.permissions.check({ permission, principal: call.caller });
    if (!result.allowed) throw new DevinError("permission_denied", `Permission denied: ${permission}.`);
  }

  private async getCapabilities(call: CallInfo): Promise<ProviderCapabilities> {
    this.requireReady();
    this.requirePermission(call, inferencePermissions.modelsRead);
    const settings = getDevinRuntimeOptions(this.config);
    const { minimizeNativeTools, disabledTools } = settings;
    const disabledToolSet = new Set(disabledTools);
    return {
      provider: PROVIDER,
      label: "Devin CLI (ACP)",
      supportsStreaming: true,
      supportsTools: true,
      supportsStructuredOutput: false,
      supportsImages: true,
      canDisableNativeTools: false,
      nativeToolsDisabled: false,
      unmediatedNativeTools: OBSERVED_NATIVE_TOOLS.map((name) => ({
        name,
        canDisable: !retainedTools.has(name),
        enabledByDefault: retainedTools.has(name) || (!minimizeNativeTools && !disabledToolSet.has(name)),
      })),
      triggersOwnCompaction: true,
      exposesCompactionBoundary: false,
    };
  }

  private async listModels(call: CallInfo): Promise<ModelInfo[]> {
    this.requireReady();
    this.requirePermission(call, inferencePermissions.modelsRead);
    return this.login.use(async () => {
      const controller = new AbortController();
      this.controllers.add(controller);
      try {
        const config = this.config;
        const currentSettings = getDevinRuntimeOptions(config);
        const auth = await this.dependencies.resolveAuth(this.context!, { ...config, minimizeNativeTools: currentSettings.minimizeNativeTools, disabledTools: currentSettings.disabledTools, readOnlyTools: currentSettings.readOnlyTools });
        if (controller.signal.aborted || this.closed) throw new DevinError("cancelled", "The model request was cancelled.");
        const models = await this.getModels(auth, controller.signal);
        return models.map((model) => structuredClone(model));
      } finally {
        this.controllers.delete(controller);
      }
    });
  }

  private async getModels(auth: Awaited<ReturnType<typeof resolveAuth>>, signal?: AbortSignal): Promise<ModelInfo[]> {
    const now = Date.now();
    if (this.modelCache?.fingerprint === auth.fingerprint && this.modelCache.expiresAt > now) return this.modelCache.models;
    if (signal?.aborted) return [];

    let entry = this.inFlightModels.get(auth.fingerprint);
    if (!entry) {
      const fetchController = new AbortController();
      const fetchPromise = this.dependencies.fetchModels(auth, fetchController.signal).then((models) => {
        if (!fetchController.signal.aborted && !this.closed) {
          this.modelCache = { fingerprint: auth.fingerprint, expiresAt: Date.now() + MODEL_CACHE_TTL_MS, models };
        }
        return models;
      });
      entry = { promise: fetchPromise, controller: fetchController, waiters: 0 };
      this.inFlightModels.set(auth.fingerprint, entry);
      const currentEntry = entry;
      void fetchPromise.then(
        () => { if (this.inFlightModels.get(auth.fingerprint) === currentEntry) this.inFlightModels.delete(auth.fingerprint); },
        () => { if (this.inFlightModels.get(auth.fingerprint) === currentEntry) this.inFlightModels.delete(auth.fingerprint); },
      );
    }

    const activeEntry = entry;
    activeEntry.waiters += 1;
    if (!signal) {
      try {
        return await activeEntry.promise;
      } finally {
        activeEntry.waiters -= 1;
      }
    }
    if (signal.aborted) {
      activeEntry.waiters -= 1;
      if (activeEntry.waiters === 0) activeEntry.controller.abort();
      return [];
    }
    return await new Promise<ModelInfo[]>((resolvePromise, rejectPromise) => {
      let settled = false;
      const done = () => {
        if (settled) return false;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        activeEntry.waiters -= 1;
        return true;
      };
      const onAbort = () => {
        if (!done()) return;
        if (activeEntry.waiters === 0) activeEntry.controller.abort();
        resolvePromise([]);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      activeEntry.promise.then(
        (models) => { if (done()) resolvePromise(models); },
        (error) => { if (done()) rejectPromise(error); },
      );
    });
  }

  private run(call: CallInfo, original: InferenceRunRequest, options: InferenceRunOptions = {}): Promise<InferenceRunResult> {
    let active!: Promise<InferenceRunResult>;
    active = this.runRequest(call, original, options).finally(() => this.activeRuns.delete(active));
    this.activeRuns.add(active);
    return active;
  }

  private async runRequest(call: CallInfo, original: InferenceRunRequest, options: InferenceRunOptions): Promise<InferenceRunResult> {
    const started = performance.now();
    let finished = false;
    const finish = (result: InferenceRunResult): InferenceRunResult => {
      if (finished) return result;
      finished = true;
      if (result.reason === "error") {
        const code = result.error?.code;
        const category = typeof code === "string" && Object.hasOwn(INFERENCE_ERROR_CODES, code) ? code : "unknown";
        // Only correlate Windline-generated UUIDs. Callers can supply arbitrary strings.
        const id = original?.runId;
        const run = typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? ` run=${id}` : "";
        this.warn(`Inference failed${run} code=${category} retryable=${result.error?.retryable === true} elapsedMs=${Math.round(performance.now() - started)}`);
      }
      safeCallback(options.onEvent, { type: "finish", reason: result.reason,
        ...(result.effortUsed ? { effortUsed: result.effortUsed } : {}),
        ...(result.structuredOutput === undefined ? {} : { structuredOutput: result.structuredOutput }),
        ...(result.usage ? { usage: result.usage } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
      return result;
    };
    if (options.signal?.aborted) return finish({ reason: "cancelled", text: "" });

    try {
      this.requireReady();
      const config = this.config;
      const registeredToolSpecs = readToolSpecs(options.tools);
      const fullToolBridge: InferenceToolBridge | undefined = options.tools
        ? { list: () => registeredToolSpecs, call: options.tools.call.bind(options.tools) }
        : undefined;
      const validatedOptions: InferenceRunOptions = fullToolBridge
        ? { ...options, tools: fullToolBridge }
        : options;
      const toolValidators = new Map<string, (value: unknown) => boolean>();
      validateRequest(original, validatedOptions, toolValidators);
      const settings = getDevinRuntimeOptions(config);
      const exposedToolSpecs = this.filterTools(registeredToolSpecs, settings.readOnlyTools);
      const exposedToolBridge: InferenceToolBridge | undefined = fullToolBridge
        ? { list: () => exposedToolSpecs, call: fullToolBridge.call }
        : undefined;
      const executionOptions: InferenceRunOptions = exposedToolBridge
        ? { ...options, tools: exposedToolBridge }
        : options;
      if (original.outputSchema !== undefined) throw new DevinError("invalid_request", "Devin ACP does not support structured output.");
      if (config.allowNativeTools !== true || original.allowNativeTools !== true) {
        throw new DevinError("permission_denied", "Devin's native tools cannot be disabled; set allowNativeTools=true in provider configuration and on each run.");
      }
      this.requirePermission(call, inferencePermissions.run, original.delegation);
      this.requirePermission(call, inferencePermissions.providerRun(PROVIDER), original.delegation);
      this.requirePermission(call, inferencePermissions.nativeToolsUse, original.delegation);
      if (original.maxOutputTokens !== undefined) {
        throw new DevinError("invalid_request", "Devin ACP does not expose a max output token setting.");
      }
      if (options.signal?.aborted) return finish({ reason: "cancelled", text: "" });

      if (!settings.enabled) throw new DevinError("provider_unavailable", "New Devin inference runs are disabled in provider configuration.");

      const event = requestData(original, call.caller, exposedToolSpecs);
      let result: InferenceRunResult | undefined;
      const emitted = await this.context!.emit("inference@1", "RunStart", event, async (envelope) => {
        const data = envelope.data as typeof event;
        const effective: InferenceRunRequest = { ...original, model: String(data.model ?? original.model) };
        if (Object.hasOwn(data, "effort")) effective.effort = data.effort as ReasoningEffort | undefined;
        if (Object.hasOwn(data, "fast")) effective.fast = data.fast as boolean | undefined;
        if (Object.hasOwn(data, "maxOutputTokens")) effective.maxOutputTokens = data.maxOutputTokens as number | undefined;
        try {
          validateEditableFields(effective);
          if (effective.outputSchema !== undefined) throw new DevinError("invalid_request", "Devin ACP does not support structured output.");
          if (effective.maxOutputTokens !== undefined) throw new DevinError("invalid_request", "Devin ACP does not expose a max output token setting.");
          result = await this.login.use(() => this.executeRun(call, effective, executionOptions, exposedToolSpecs, toolValidators, settings, config));
        } catch (error) {
          const mapped = toInferenceError(error, options.signal?.aborted);
          result = mapped.code === "cancelled"
            ? { reason: "cancelled", text: "" }
            : { reason: "error", text: "", error: mapped };
        }
        return result ? runEndSummary(result) : { reason: "error" };
      }, { editableFields: ["/model", "/effort", "/fast", "/maxOutputTokens"] });

      if (options.signal?.aborted || this.closed) {
        return finish({
          reason: "cancelled",
          text: result?.text ?? "",
          ...(result?.reasoning ? { reasoning: result.reasoning } : {}),
          ...(result?.usage ? { usage: result.usage } : {}),
          ...(result?.compactions?.length ? { compactions: result.compactions } : {}),
        });
      }
      if (emitted.cancelled || !result) {
        const error: InferenceError = { code: "permission_denied", message: "Inference run was rejected by a policy check.", retryable: false };
        return finish({ reason: "error", text: "", error });
      }
      return finish(result);
    } catch (error) {
      const mapped = toInferenceError(error, options.signal?.aborted);
      return finish(mapped.code === "cancelled"
        ? { reason: "cancelled", text: "" }
        : { reason: "error", text: "", error: mapped });
    }
  }

  private async executeRun(
    call: CallInfo,
    req: InferenceRunRequest,
    options: InferenceRunOptions,
    toolSpecs: InferenceToolSpec[],
    toolValidators: ReadonlyMap<string, (value: unknown) => boolean>,
    settings: ReturnType<typeof getDevinRuntimeOptions>,
    config: DevinConfig,
  ): Promise<InferenceRunResult> {
    const { minimizeNativeTools, disabledTools, readOnlyTools } = settings;
    const disabledToolSet = new Set(disabledTools);
    const mcpToolByMetaName = new Map<string, string>();
    for (const spec of toolSpecs) mcpToolByMetaName.set(`mcp__windline__${spec.name}`, spec.name);
    let cleanupProfile: (() => Promise<void>) | undefined;
    const controller = new AbortController();
    this.controllers.add(controller);
    const externalAbort = () => controller.abort();
    options.signal?.addEventListener("abort", externalAbort, { once: true });
    if (options.signal?.aborted || this.closed) controller.abort();

    let prepared: Awaited<ReturnType<typeof prepareTurn>> | undefined;
    let transport: DevinSessionTransport | undefined;
    let toolBridge: Awaited<ReturnType<typeof openToolBridge>> | undefined;
    let sessionId: string | undefined;
    let promptActive = false;
    let text = "";
    let reasoning = "";
    let usage: TokenUsage | undefined;
    let lastUsageSent: TokenUsage | undefined;
    let replayingLoad = false;
    const mcpCalls = new Map<string, string>();
    const nativeCalls = new Map<string, NativeCall>();
    const nativePermissionDecisions = new Set<string>();
    const compactions: Array<{ owner: "harness"; provider: string; coversThroughMessageId: string; summary?: string | null; usage?: TokenUsage }> = [];
    const compactionSummaries = new Map<string, string>();
    const emittedCompactions = new Set<string>();
    const inputIndex = req.handoff?.input
      ? req.handoff.entries.findIndex((entry) => entry.id === req.handoff!.input!.fromEntryId)
      : -1;
    const compactionBoundary = inputIndex > 0 ? req.handoff!.entries[inputIndex - 1]!.id : undefined;
    const publish = (event: InferenceStreamEvent): void => {
      if (controller.signal.aborted || this.closed) return;
      if (event.type === "tool_call_end" && event.mediation === "windline" && event.result.isError && !event.result.cancelled) {
        this.warn("Windline tool call failed.");
      }
      safeCallback(options.onEvent, event);
    };

    const setUsage = (next: TokenUsage | undefined): void => {
      if (!next) return;
      usage = next;
      if (!sameUsage(lastUsageSent, usage)) {
        lastUsageSent = usage;
        publish({ type: "usage", usage });
      }
    };

    const emitCompaction = async (id: string, update: AcpRecord): Promise<void> => {
      if (!compactionBoundary || emittedCompactions.has(id)) return;
      const fromUpdate = asString(update.summary);
      const summaryText = (fromUpdate ?? compactionSummaries.get(id) ?? "").trim();
      const report = {
        owner: "harness" as const,
        provider: PROVIDER,
        coversThroughMessageId: compactionBoundary,
        ...(summaryText ? { summary: summaryText } : { summary: null }),
        ...(usage ? { usage } : {}),
      };
      emittedCompactions.add(id);
      compactions.push(report);
      publish({ type: "compaction", report });
      const payload = {
        owner: "harness",
        provider: PROVIDER,
        ...(req.runId ? { runId: req.runId } : {}),
        caller: call.caller,
        ...(req.ownerUserId ? { ownerUserId: req.ownerUserId } : {}),
        coversThroughMessageId: report.coversThroughMessageId,
        ...(report.usage?.contextTokens === undefined ? {} : { tokensBefore: report.usage.contextTokens }),
        ...(report.usage === undefined ? {} : { usage: report.usage }),
      };
      await this.context?.emit("inference@1", "Compaction", payload);
    };

    const isRegisteredMcpCall = (update: AcpRecord): { callId: string; name: string; metadataName: string } | undefined => {
      const callId = asString(update.toolCallId);
      const meta = metadata(update);
      const eventType = asString(meta["cognition.ai/eventType"]);
      const inferenceName = asString(meta["cognition.ai/inferenceToolName"]);
      const toolName = asString(meta["cognition.ai/toolName"]);
      if (!callId || eventType !== "mcp_tool_call" || !inferenceName || inferenceName !== toolName) return undefined;
      const name = mcpToolByMetaName.get(inferenceName);
      if (!name) return undefined;
      return { callId, name, metadataName: inferenceName };
    };

    const handleNotification = (method: string, params: AcpRecord): void => {
      if (method !== "session/update" || replayingLoad || controller.signal.aborted || this.closed || !sessionId || params.sessionId !== sessionId) return;
      const update = isObject(params.update) ? params.update : params;
      const kind = asString(update.sessionUpdate);
      if (!kind) return;

      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        const part = asRecord(update.content);
        if (part.type !== "text" || typeof part.text !== "string") return;
        if (kind === "agent_message_chunk") {
          text += part.text;
          publish({ type: "text_delta", text: part.text });
        } else {
          reasoning += part.text;
          publish({ type: "reasoning_delta", text: part.text });
        }
        return;
      }

      if (kind === "usage_update") {
        setUsage(usageFrom(update, update));
        return;
      }

      if (kind === "tool_call") {
        const mcpCall = isRegisteredMcpCall(update);
        const callId = asString(update.toolCallId);
        const meta = metadata(update);
        const toolName = asString(meta["cognition.ai/inferenceToolName"]);
        if (mcpCall) {
          mcpCalls.set(mcpCall.callId, mcpCall.metadataName);
          return;
        }
        if (!callId) return;
        const nativeName = toolName ?? asString(update.name);
        const name = nativeName ?? asString(update.title) ?? "unknown";
        const input = toolInput(update);
        const isMcp = meta["cognition.ai/eventType"] === "mcp_tool_call" ||
          [nativeName, update.name, meta["cognition.ai/toolName"]].some(
            (value) => typeof value === "string" && value.startsWith("mcp__windline__"),
          );
        nativeCalls.set(callId, { name, permissionRule: isMcp ? undefined : nativeName, input });
        publish({ type: "tool_call_start", callId, name, input, mediation: "native" });
        return;
      }

      if (kind === "tool_call_update") {
        const callId = asString(update.toolCallId);
        if (!callId) return;
        const status = asString(update.status);
        if (status !== "completed" && status !== "failed") return;
        if (mcpCalls.delete(callId)) return;
        const callInfo = nativeCalls.get(callId);
        if (!callInfo) return;
        nativeCalls.delete(callId);
        const result: ToolResult = { content: toolResultParts(update), ...(status === "failed" ? { isError: true } : {}) };
        publish({ type: "tool_call_end", callId, name: callInfo.name, mediation: "native", result });
        return;
      }

      if (kind === "compaction_summary_chunk") {
        const id = asString(update.compactionId) ?? "default";
        const part = asRecord(update.content);
        const summaryChunk = asString(part.text) ?? asString(update.text) ?? asString(update.summary);
        if (summaryChunk) compactionSummaries.set(id, (compactionSummaries.get(id) ?? "") + summaryChunk);
        return;
      }

      if (kind === "compaction_update") {
        const id = asString(update.compactionId) ?? "default";
        if (typeof update.summary === "string") compactionSummaries.set(id, update.summary);
        const status = asString(update.status);
        if (status === "completed" || status === "complete" || status === "done") {
          void emitCompaction(id, update).catch(() => this.warn("Compaction event delivery failed."));
        }
      }
    };

    const requestPermission: AcpRequestHandler = async (method, params) => {
      if (method !== "session/request_permission" || !promptActive || !sessionId || params.sessionId !== sessionId) {
        return permissionResponse(params, false);
      }
      const toolCall = asRecord(params.toolCall);
      const callId = asString(toolCall.toolCallId);
      const meta = metadata(toolCall);
      const rule = asString(meta["cognition.ai/permissionRule"]);
      if (!callId?.trim() || !rule?.trim() || controller.signal.aborted || this.closed) return permissionResponse(params, false);
      if (mcpCalls.has(callId)) return permissionResponse(params, mcpCalls.get(callId) === rule);
      const nativeCall = nativeCalls.get(callId);
      if (minimizeNativeTools || !nativeCall?.permissionRule || disabledToolSet.has(nativeCall.name) || disabledToolSet.has(nativeCall.permissionRule) ||
        !isObject(nativeCall.input) || rule !== nativeCall.permissionRule || nativePermissionDecisions.has(callId) || !options.requestApproval) {
        return permissionResponse(params, false);
      }
      // Reserve the call before awaiting user input so duplicate/concurrent ACP
      // prompts cannot obtain multiple decisions for one native operation.
      nativePermissionDecisions.add(callId);
      let approved = false;
      try {
        approved = await options.requestApproval({
          prompt: `Devin requests permission to use ${nativeCall.name}. Input: ${JSON.stringify(nativeCall.input)}`,
          toolCallId: callId,
          metadata: { provider: PROVIDER, toolName: nativeCall.name, nativeTool: nativeCall.permissionRule, permissionRule: rule },
        }, controller.signal);
      } catch {
        approved = false;
      }
      if (controller.signal.aborted || this.closed || !promptActive || nativeCalls.get(callId) !== nativeCall) approved = false;
      return permissionResponse(params, approved === true);
    };

    try {
      if (controller.signal.aborted) return { reason: "cancelled", text: "" };
      const auth = await this.dependencies.resolveAuth(this.context!, {
        ...config, minimizeNativeTools, disabledTools, readOnlyTools,
      }, settings.additionalDisabledTools.length > 0);
      cleanupProfile = auth.cleanupProfile;
      if (controller.signal.aborted) return { reason: "cancelled", text: "" };
      const [workspaceResult, modelsResult] = await Promise.allSettled([
        this.resolveWorkspace(req.workspaceDir, auth.cwd),
        this.getModels(auth, controller.signal),
      ]);
      if (workspaceResult.status === "rejected") throw workspaceResult.reason;
      if (modelsResult.status === "rejected") throw modelsResult.reason;
      const originalWorkspace = workspaceResult.value;
      const models = modelsResult.value;
      if (controller.signal.aborted) return { reason: "cancelled", text: "" };
      const resolvedModel = this.dependencies.resolveModel(models, req);
      const model = models.find((item) => item.id === resolvedModel.id);
      if (!model) throw new DevinError("model_not_found", "The selected Devin model is not in the available model list.");
      if (req.fast !== undefined && resolvedModel.speed === undefined) {
        throw new DevinError("invalid_request", "Devin cannot apply the requested speed setting to this model.");
      }
      const effortUsed = isReasoningEffort(resolvedModel.thoughtLevel) ? resolvedModel.thoughtLevel : undefined;
      const effectiveRequest: InferenceRunRequest = { ...req, model: resolvedModel.id, workspaceDir: originalWorkspace };

      const toolBridgeInput = options.tools && toolSpecs.length > 0 ? options.tools : undefined;
      const prepareTurnArgs = {
        warn: (message: string) => this.warn(message),
        dataDir: this.context!.dataDir,
        cwd: originalWorkspace,
        contextWindow: resolvedModel.contextWindow ?? model.contextWindow,
        // A resumed ACP session must have the same tool policy. Keep the
        // original cache identity for runs without exclusions or annotations.
        authKey: disabledTools.length || readOnlyTools
          ? JSON.stringify([auth.fingerprint, minimizeNativeTools, disabledTools, readOnlyTools])
          : minimizeNativeTools ? auth.fingerprint + ":minimal" : auth.fingerprint,
        req: effectiveRequest,
        opts: { ...options, signal: controller.signal },
        config: {
          handoffTokenCap: settings.handoffTokenCap,
          sessionCacheTtlDays: settings.sessionCacheTtlDays,
        },
      };
      if (toolBridgeInput) {
        const [bridgeResult, preparedResult] = await Promise.allSettled([
          this.dependencies.openToolBridge(toolBridgeInput, controller.signal, publish, readOnlyTools, toolValidators),
          this.dependencies.prepareTurn(prepareTurnArgs),
        ]);
        if (bridgeResult.status === "fulfilled") toolBridge = bridgeResult.value;
        if (preparedResult.status === "fulfilled") prepared = preparedResult.value;
        if (bridgeResult.status === "rejected") throw bridgeResult.reason;
        if (preparedResult.status === "rejected") throw preparedResult.reason;
        prepared = preparedResult.value;
      } else {
        prepared = await this.dependencies.prepareTurn(prepareTurnArgs);
      }
      if (controller.signal.aborted) return { reason: "cancelled", text: "" };
      // Devin does not expose a per-session native tool registry through ACP.
      // Without the host callback, its own normal policy can still run tools
      // that do not emit a permission request, so reject before starting ACP.
      if (!options.requestApproval) {
        throw new DevinError("permission_denied", "Devin native tools require a requestApproval callback.");
      }

      transport = this.dependencies.transportFactory({
        executable: auth.executable,
        args: [
          ...(auth.agentConfigPath ? ["--config", auth.agentConfigPath] : []),
          "--permission-mode", "normal", "acp", "--process-model", "in-process", "--model", resolvedModel.id,
        ],
        cwd: auth.cwd,
        env: auth.environment,
        onNotification: handleNotification,
        onRequest: requestPermission,
      });
      this.transports.add(transport);

      const initialize = rpcResponse(await transport.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "windline-devin", version: "0.1.0" },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { compaction: {} },
        },
      }, { signal: controller.signal, timeoutMs: REQUEST_TIMEOUT_MS }));
      if (initialize.protocolVersion !== 1) throw new DevinError("provider_error", "Devin ACP did not negotiate protocol version 1.");
      const agentCapabilities = asRecord(initialize.agentCapabilities);
      const sessionCapabilities = asRecord(agentCapabilities.sessionCapabilities);
      const canCloseSession = sessionCapabilities.close === true || isObject(sessionCapabilities.close);
      const mcpServers = toolBridge ? [toolBridge.server] : [];
      let session: AcpSessionResult;
      let content = safePromptContent(prepared.content);
      const preparedResume = prepared.resume;

      if (preparedResume && agentCapabilities.loadSession === true) {
        replayingLoad = true;
        try {
          const loaded = rpcResponse(await transport.request("session/load", {
            sessionId: preparedResume,
            cwd: auth.cwd,
            mcpServers,
          }, { signal: controller.signal, timeoutMs: REQUEST_TIMEOUT_MS }));
          session = this.sessionFromResponse(loaded, preparedResume);
        } catch (error) {
          if (!isMissingSessionLoad(error) || controller.signal.aborted) throw error;
          this.warn("Native session missing. Starting a new session with handoff history.");
          const fallback = await prepared.fallback();
          content = safePromptContent(fallback.content);
          const created = rpcResponse(await transport.request("session/new", {
            cwd: auth.cwd,
            mcpServers,
          }, { signal: controller.signal, timeoutMs: REQUEST_TIMEOUT_MS }));
          session = this.sessionFromResponse(created);
        } finally {
          replayingLoad = false;
        }
      } else {
        if (preparedResume) {
          this.warn("ACP session loading unsupported. Starting a new session with handoff history.");
          const fallback = await prepared.fallback();
          content = safePromptContent(fallback.content);
        }
        const created = rpcResponse(await transport.request("session/new", {
          cwd: auth.cwd,
          mcpServers,
        }, { signal: controller.signal, timeoutMs: REQUEST_TIMEOUT_MS }));
        session = this.sessionFromResponse(created);
      }
      sessionId = session.sessionId;

      const cancelSession = (): void => {
        if (!sessionId || !transport) return;
        transport.notify?.("session/cancel", { sessionId });
      };
      controller.signal.addEventListener("abort", cancelSession, { once: true });
      try {
        await this.ensureConfiguration(transport, sessionId, session.configOptions, resolvedModel, req.fast, controller.signal);
        promptActive = true;
        const promptResult = rpcResponse(await transport.request("session/prompt", {
          sessionId,
          prompt: content,
        }, { signal: controller.signal, timeoutMs: PROMPT_TIMEOUT_MS }));
        promptActive = false;
        const promptUsage = usageFrom(promptResult.usage);
        setUsage(promptUsage ? { ...promptUsage, ...(usage?.contextTokens === undefined ? {} : { contextTokens: usage.contextTokens }) } : usage);
        if (controller.signal.aborted) {
          return {
            reason: "cancelled",
            text,
            ...(reasoning ? { reasoning } : {}),
            ...(usage ? { usage } : {}),
            ...(compactions.length ? { compactions } : {}),
          };
        }

        const stopReason = asString(promptResult.stopReason);
        if (stopReason === "cancelled") {
          return { reason: "cancelled", text, ...(reasoning ? { reasoning } : {}), ...(usage ? { usage } : {}) };
        }
        if (stopReason === "refusal") {
          const error: InferenceError = { code: "provider_error", message: "Devin refused the request.", retryable: false, providerCode: "refusal" };
          return { reason: "error", text, ...(reasoning ? { reasoning } : {}), ...(usage ? { usage } : {}), error };
        }
        if (stopReason !== "end_turn" && stopReason !== "max_tokens" && stopReason !== "max_turn_requests") {
          const error: InferenceError = { code: "provider_error", message: "Devin returned an unknown stop reason.", retryable: false };
          return { reason: "error", text, ...(reasoning ? { reasoning } : {}), ...(usage ? { usage } : {}), error };
        }

        await prepared.commit(sessionId, usage?.contextTokens, resolvedModel.contextWindow ?? model.contextWindow);
        if (canCloseSession) {
          try { await transport.request("session/close", { sessionId }, { timeoutMs: CANCEL_DRAIN_MS }); }
          catch { this.warn("ACP session close failed."); }
        }
        return {
          reason: stopReason === "end_turn" ? "stop" : "length",
          text,
          ...(reasoning ? { reasoning } : {}),
          ...(effortUsed ? { effortUsed } : {}),
          ...(usage ? { usage } : {}),
          ...(compactions.length ? { compactions } : {}),
        };
      } finally {
        promptActive = false;
        controller.signal.removeEventListener("abort", cancelSession);
      }
    } catch (error) {
      const mapped = toInferenceError(error, controller.signal.aborted);
      if (mapped.code === "cancelled") {
        return {
          reason: "cancelled",
          text,
          ...(reasoning ? { reasoning } : {}),
          ...(usage ? { usage } : {}),
          ...(compactions.length ? { compactions } : {}),
        };
      }
      return {
        reason: "error",
        text,
        ...(reasoning ? { reasoning } : {}),
        ...(usage ? { usage } : {}),
        ...(compactions.length ? { compactions } : {}),
        error: mapped,
      };
    } finally {
      options.signal?.removeEventListener("abort", externalAbort);
      this.controllers.delete(controller);
      if (transport) {
        this.transports.delete(transport);
        await transport.close().catch(() => this.warn("ACP transport cleanup failed."));
      }
      await cleanupProfile?.().catch(() => this.warn("Tool profile cleanup failed."));
      if (toolBridge) await toolBridge.close().catch(() => this.warn("Tool bridge cleanup failed."));
      if (prepared) await prepared.close().catch(() => this.warn("Session cleanup failed."));
    }
  }

  private sessionFromResponse(response: AcpRecord, fallbackSessionId?: string): AcpSessionResult {
    const sessionId = asString(response.sessionId) ?? fallbackSessionId;
    if (!sessionId) throw new DevinError("provider_error", "Devin ACP did not return a session ID.");
    return { sessionId, configOptions: configOptions(response.configOptions) };
  }

  private async ensureConfiguration(
    transport: DevinSessionTransport,
    sessionId: string,
    originalOptions: AcpConfigOption[],
    model: Awaited<ReturnType<typeof resolveModel>>,
    requestedFast: boolean | undefined,
    signal: AbortSignal,
  ): Promise<AcpConfigOption[]> {
    let options = originalOptions;
    const expectedOptions: Array<{ category: string; id: string; value: string }> = [];
    const apply = async (category: string, id: string, expected: string): Promise<void> => {
      let option = optionByCategory(options, category, id);
      const current = optionValue(option);
      if (current !== expected) {
        if (!optionAccepts(option, expected)) throw new DevinError("model_not_found", `Devin does not offer the requested ${category} value.`);
        const response = rpcResponse(await transport.request("session/set_config_option", {
          sessionId,
          configId: option.id,
          value: expected,
        }, { signal, timeoutMs: REQUEST_TIMEOUT_MS }));
        options = mergeConfigOptions(options, response);
        option = optionByCategory(options, category, id);
      }
      if (optionValue(option) !== expected) throw new DevinError("model_not_found", `Devin did not apply the requested ${category} value.`);
    };

    const modelOption = optionByCategory(options, "model", "model");
    const currentModelValue = optionValue(modelOption);
    const selectedModelValue = currentModelValue && model.modelOptions.includes(currentModelValue)
      ? currentModelValue
      : model.modelValue;
    if (!model.modelOptions.includes(selectedModelValue)) {
      throw new DevinError("model_not_found", "The selected Devin model is outside the requested model tier.");
    }
    await apply("model", "model", selectedModelValue);
    if (model.thoughtLevel !== undefined) await apply("thought_level", "thought_level", model.thoughtLevel);
    let applySpeed = false;
    if (model.speed !== undefined) {
      const speedOption = optionalOptionByCategory(options, "speed", "speed");
      const implicitDefault = model.speed === "standard" && requestedFast === undefined;
      if (!speedOption && !implicitDefault) throw new DevinError("invalid_request", "Devin cannot apply the requested speed setting.");
      if (speedOption) {
        await apply("speed", "speed", model.speed);
        applySpeed = true;
      }
    }
    expectedOptions.push({ category: "model", id: "model", value: selectedModelValue });
    if (model.thoughtLevel !== undefined) expectedOptions.push({ category: "thought_level", id: "thought_level", value: model.thoughtLevel });
    if (applySpeed) expectedOptions.push({ category: "speed", id: "speed", value: model.speed! });
    for (const setting of expectedOptions) {
      if (optionValue(optionByCategory(options, setting.category, setting.id)) !== setting.value) {
        throw new DevinError("model_not_found", `Devin did not retain the requested ${setting.category} value.`);
      }
    }
    return options;
  }

  private async resolveWorkspace(supplied: string | undefined, fallback: string): Promise<string> {
    const workspaceInput = supplied ?? fallback;
    let original: string;
    try {
      const resolved = resolve(workspaceInput);
      const info = await stat(resolved);
      if (!info.isDirectory()) throw new Error("not a directory");
      original = await realpath(resolved);
    } catch {
      if (supplied !== undefined) throw new DevinError("invalid_request", "workspaceDir must be an existing directory.");
      throw new DevinError("provider_unavailable", "The configured Devin workspace directory is unavailable.", true);
    }
    return original;
  }

  private filterTools(specs: InferenceToolSpec[], readOnlyTools?: string[]): InferenceToolSpec[] {
    if (readOnlyTools === undefined) return specs;
    const allowlist = new Set(readOnlyTools);
    return specs.filter((spec) => allowlist.has(spec.name));
  }
}
