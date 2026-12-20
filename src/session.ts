import { createHash } from "node:crypto";
import type { ContextHandoff, HandoffEntry, InferenceRunOptions, InferenceRunRequest } from "@windline/sdk";
import {
  inferenceError,
  prependHistory,
  prependInitialInstructions,
  selectHistory,
  turnContent,
  WINDLINE_SYSTEM_INSTRUCTIONS,
  type DevinPrompt,
  type SelectedHistory,
} from "./handoff.js";
import {
  DEVIN_PROVIDER,
  SessionCache,
  canResume,
  compatibilityKey,
  entriesBeforeInput,
  missedHistory,
  missedHistoryForResumed,
  type SessionRecord,
} from "./session-cache.js";

export const DEFAULT_SESSION_CACHE_TTL_DAYS = 30;
const AUTO_PRUNE_INTERVAL_MS = 5 * 60_000;
const sessionLockTails = new Map<string, Promise<void>>();
const lastPrunedAt = new Map<string, number>();

export { DEVIN_PROVIDER, SessionCache, canResume, compatibilityKey, missedHistory };
export { canonicalDataDir } from "./session-cache.js";
export type { SessionRecord };

export type PrepareTurnConfig = {
  handoffTokenCap?: number;
  sessionCacheTtlDays?: number;
};

export type PreparedFallback = { content: DevinPrompt };

export type PreparedTurn = {
  content: DevinPrompt;
  resume?: string;
  fallback(): Promise<PreparedFallback>;
  commit(nativeId: string, contextTokens?: number, contextWindow?: number): Promise<void>;
  close(): Promise<void>;
};

export type PrepareTurnArgs = {
  warn?: (message: string) => void;
  dataDir: string;
  cwd: string;
  contextWindow?: number;
  /** Non-secret fingerprint of the selected auth mode/account/backend. */
  authKey: string;
  req: InferenceRunRequest;
  opts: InferenceRunOptions;
  config?: PrepareTurnConfig;
};

/** Prepare the ACP prompt and optional compatible native session continuation. */
export async function prepareTurn(args: PrepareTurnArgs): Promise<PreparedTurn> {
  if (!args || typeof args.dataDir !== "string" || !args.dataDir || typeof args.cwd !== "string" || !args.cwd) {
    throw new TypeError("prepareTurn requires dataDir and cwd paths.");
  }
  if (typeof args.authKey !== "string") throw new TypeError("prepareTurn requires a non-secret authKey fingerprint.");
  throwIfAborted(args.opts.signal);

  const req = args.req;
  const opts = args.opts;
  if (!req.handoff) {
    const content = prependInitialInstructions(await turnContent(req, opts), req.systemPrompt);
    return {
      content,
      fallback: async () => ({ content }),
      commit: async () => undefined,
      close: async () => undefined,
    };
  }

  const handoff = req.handoff;
  validateSessionHandoff(handoff);
  const cache = new SessionCache(args.dataDir, args.config?.sessionCacheTtlDays ?? DEFAULT_SESSION_CACHE_TTL_DAYS);
  const releaseSessionLock = await acquireSessionLock(`${cache.directory}\u0000${handoff.sessionId}`, opts.signal);
  try {
    const invalidate = () => cache.delete(handoff.sessionId).catch(() => args.warn?.("Session cache invalidation failed."));
    const now = Date.now();
    if (now - (lastPrunedAt.get(cache.directory) ?? 0) >= AUTO_PRUNE_INTERVAL_MS) {
      lastPrunedAt.set(cache.directory, now);
      await cache.prune().catch(() => args.warn?.("Session cache pruning failed."));
    }
    const content = await turnContent(req, opts);
    const systemPromptHash = hash([
      WINDLINE_SYSTEM_INSTRUCTIONS,
      handoff.systemPromptHash ?? "",
      req.systemPrompt ?? "",
    ].join("\u0000"));
    const toolSpecs = opts.tools?.list() ?? handoff.tools ?? [];
    const compatibility = compatibilityKey({
      model: req.model,
      // Keep the workspace key exactly as supplied by the session owner.
      cwd: args.cwd,
      authKey: args.authKey,
      systemPromptHash,
      tools: toolSpecs,
      allowNativeTools: req.allowNativeTools === true,
    });

    const baseRecord = await cache.get(handoff.sessionId);
    const resumedRecord = baseRecord && canResume(baseRecord, handoff, compatibility) ? baseRecord : undefined;
    if (baseRecord && !resumedRecord) await invalidate();
    const contextWindow = isContextWindow(resumedRecord?.contextWindow) ? resumedRecord.contextWindow : args.contextWindow;
    const historyToSend = missedHistoryForResumed(resumedRecord, handoff);
    const historyOptions = {
      tokenCap: args.config?.handoffTokenCap,
      contextWindow,
      systemPrompt: req.systemPrompt,
      toolSpecs,
      ...(resumedRecord?.contextTokens === undefined ? {} : { contextTokens: resumedRecord.contextTokens }),
    };
    const selected = selectHistory(handoff, historyToSend, historyOptions);
    let activeResume = resumedRecord?.nativeSessionId;
    let activeRecord = resumedRecord;
    let activeSelected = selected;
    let committed = false;
    let closed = false;
    let fallbackPromise: Promise<PreparedFallback> | undefined;

    const initialContent = (): DevinPrompt => prependInitialInstructions(
      prependHistory(content, selected.content),
      req.systemPrompt,
    );
    const turnContentWithMissedHistory = (): DevinPrompt => resumedRecord
      ? prependHistory(content, selected.content)
      : initialContent();
    const preparedContent = turnContentWithMissedHistory();

    const fallback = async (): Promise<PreparedFallback> => {
      if (fallbackPromise) return fallbackPromise;
      fallbackPromise = (async () => {
        // A failed load or prompt may have left the native transcript uncertain.
        // Forget its cache entry and reconstruct the next fresh prompt from Windline history.
        await invalidate();
        activeRecord = undefined;
        activeResume = undefined;
        const freshHistory = selectHistory(handoff, entriesBeforeInput(handoff), {
          tokenCap: args.config?.handoffTokenCap,
          contextWindow: args.contextWindow,
          systemPrompt: req.systemPrompt,
          toolSpecs,
        });
        activeSelected = freshHistory;
        return { content: prependInitialInstructions(prependHistory(content, freshHistory.content), req.systemPrompt) };
      })();
      return fallbackPromise;
    };

    const commit = async (nativeId: string, contextTokens?: number, reportedContextWindow?: number): Promise<void> => {
      if (committed || closed) return;
      if (typeof nativeId !== "string" || nativeId.length === 0 || nativeId.length > 16_384 ||
          (activeResume !== undefined && nativeId !== activeResume)) {
        await invalidate();
        committed = true;
        return;
      }

      const inputIndex = handoff.entries.findIndex((entry) => entry.id === handoff.input!.fromEntryId);
      const coverage = mergeCoverage({ handoff, inputIndex, selected: activeSelected, previous: activeRecord, provider: DEVIN_PROVIDER });
      const runId = req.runId ?? handoff.runId;
      const served = [...(activeRecord?.served ?? [])];
      if (runId && !served.includes(runId)) served.push(runId);
      const storedContextWindow = isContextWindow(reportedContextWindow) ? reportedContextWindow
        : isContextWindow(activeRecord?.contextWindow) ? activeRecord.contextWindow
          : isContextWindow(resumedRecord?.contextWindow) ? resumedRecord.contextWindow
            : undefined;
      const record: SessionRecord = {
        nativeSessionId: nativeId,
        compatibility,
        model: req.model,
        cwd: args.cwd,
        coverage,
        served: served.slice(-20_000),
        compactions: activeRecord?.compactions ?? [],
        ...(isContextTokenCount(contextTokens)
          ? { contextTokens }
          : activeRecord?.contextTokens === undefined ? {} : { contextTokens: activeRecord.contextTokens }),
        ...(storedContextWindow === undefined ? {} : { contextWindow: storedContextWindow }),
      };
      try {
        await cache.set(handoff.sessionId, record);
      } catch {
        args.warn?.("Session cache write failed. The next turn may need to rebuild history.");
        await invalidate();
      }
      committed = true;
    };

    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      try {
        // Failed/cancelled turns may have changed a native session partially.
        // ACP has no general delete method here, so invalidate only our cache.
        if (!committed) await invalidate();
      } finally {
        releaseSessionLock();
      }
    };

    return {
      content: preparedContent,
      ...(activeResume ? { resume: activeResume } : {}),
      fallback,
      commit,
      close,
    };
  } catch (error) {
    releaseSessionLock();
    throw error;
  }
}

function mergeCoverage(args: {
  handoff: ContextHandoff;
  inputIndex: number;
  selected: SelectedHistory;
  previous: SessionRecord | undefined;
  provider: string;
}): SessionRecord["coverage"] {
  if (args.inputIndex < 0) throw inferenceError("invalid_request", "The handoff input entry is missing.");
  const existing = new Map((args.previous?.coverage ?? []).map((item) => [item.id, item]));
  const included = new Set(args.selected.included.map((entry) => entry.id));
  const servedSet = new Set(args.previous?.served ?? []);
  const result = [...(args.previous?.coverage ?? [])];

  for (let index = 0; index < args.inputIndex; index += 1) {
    const entry = args.handoff.entries[index]!;
    if (existing.has(entry.id)) continue;
    const servedByThisProvider = entry.origin?.provider === args.provider && typeof entry.origin.runId === "string" &&
      servedSet.has(entry.origin.runId);
    result.push({ id: entry.id, hash: entry.hash, imported: servedByThisProvider || included.has(entry.id) });
  }
  // turnContent sends every queued user entry from the current input boundary onward.
  for (let index = args.inputIndex; index < args.handoff.entries.length; index += 1) {
    const entry = args.handoff.entries[index]!;
    if (entry.role !== "user" || existing.has(entry.id)) continue;
    result.push({ id: entry.id, hash: entry.hash, imported: true });
  }
  return result.slice(-100_000);
}

function validateSessionHandoff(handoff: ContextHandoff): void {
  if (!handoff || typeof handoff.sessionId !== "string" || !handoff.sessionId || !Array.isArray(handoff.entries) || !handoff.input) {
    throw inferenceError("invalid_request", "The session handoff is malformed.");
  }
  const seen = new Set<string>();
  for (const entry of handoff.entries) {
    if (!entry || typeof entry.id !== "string" || !entry.id || typeof entry.hash !== "string" || !Array.isArray(entry.parts) || seen.has(entry.id)) {
      throw inferenceError("invalid_request", "The session handoff contains an invalid or duplicate entry.");
    }
    seen.add(entry.id);
  }
  if (!seen.has(handoff.input.fromEntryId)) throw inferenceError("invalid_request", "The handoff input entry is missing.");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw inferenceError("cancelled", "Inference input preparation was cancelled.");
}

async function acquireSessionLock(key: string, signal?: AbortSignal): Promise<() => void> {
  const previous = sessionLockTails.get(key) ?? Promise.resolve();
  let unlockCurrent!: () => void;
  const current = new Promise<void>((resolvePromise) => { unlockCurrent = resolvePromise; });
  const tail = previous.catch(() => undefined).then(() => current);
  sessionLockTails.set(key, tail);

  try {
    if (signal?.aborted) throw inferenceError("cancelled", "Inference input preparation was cancelled.");
    if (signal) {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        let settled = false;
        const cleanup = () => signal.removeEventListener("abort", onAbort);
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectPromise(inferenceError("cancelled", "Inference input preparation was cancelled."));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        previous.then(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePromise();
        }, () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePromise();
        });
      });
    } else {
      await previous.catch(() => undefined);
    }
    if (signal?.aborted) throw inferenceError("cancelled", "Inference input preparation was cancelled.");
  } catch (error) {
    unlockCurrent();
    void tail.then(() => {
      if (sessionLockTails.get(key) === tail) sessionLockTails.delete(key);
    });
    throw error;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    unlockCurrent();
    void tail.then(() => {
      if (sessionLockTails.get(key) === tail) sessionLockTails.delete(key);
    });
  };
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isContextTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isContextWindow(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}
