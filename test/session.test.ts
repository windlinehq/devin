import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { ContextHandoff, HandoffEntry, InferenceRunRequest } from "@windline/sdk";
import { WINDLINE_SYSTEM_INSTRUCTIONS } from "../src/handoff.js";
import { SessionCache, canResume, compatibilityKey, prepareTurn, type SessionRecord } from "../src/session.js";

const roots: string[] = [];
const provider = "windline-devin";
const cwd = "/workspace/project/../project";

afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "windline-devin-session-"));
  roots.push(path);
  return path;
}

function entry(
  id: string,
  role: HandoffEntry["role"] = "user",
  text = id,
  overrides: Partial<HandoffEntry> = {},
): HandoffEntry {
  return {
    id,
    seq: 1,
    role,
    kind: "message",
    status: "completed",
    parts: [{ type: "text", text }],
    hash: `hash-${id}`,
    createdAt: 1,
    ...overrides,
  };
}

function handoff(entries: HandoffEntry[], inputId: string, runId: string): ContextHandoff {
  return {
    version: 1,
    sessionId: "Windline session/with:opaque-id",
    runId,
    target: { provider, model: "swe-2-1-medium" },
    entries,
    input: { fromEntryId: inputId },
    tools: [],
  };
}

function request(value: ContextHandoff, overrides: Partial<InferenceRunRequest> = {}): InferenceRunRequest {
  return { runId: value.runId, model: "swe-2-1-medium", handoff: value, ...overrides };
}

function textContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => block && typeof block === "object" && "text" in block && typeof block.text === "string"
    ? [block.text]
    : []).join("\n");
}

function baseRecord(nativeSessionId = "opaque ACP/session id", overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    nativeSessionId,
    compatibility: "compat-a",
    model: "swe-2-1-medium",
    cwd,
    coverage: [],
    served: [],
    compactions: [],
    ...overrides,
  };
}

function legacyCompatibilityKey(args: {
  model: string;
  cwd: string;
  authKey: string;
  systemPromptHash: string;
  tools: unknown;
  allowNativeTools: boolean;
}): string {
  const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
  const stableJson = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
    if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
  };
  return hash(stableJson({
    provider,
    model: args.model,
    cwd: args.cwd,
    authKey: hash(args.authKey),
    systemPromptHash: args.systemPromptHash,
    tools: args.tools,
    allowNativeTools: args.allowNativeTools,
  }));
}

describe("Devin session cache", () => {
  test("stores an opaque ACP ID under a hashed Windline key and expires records by TTL", async () => {
    const root = await makeRoot();
    const cache = new SessionCache(root, 1);
    const value = baseRecord("server:opaque/native id with / separators");
    const windlineId = "../../path-like-session-id";
    await cache.set(windlineId, value);
    expect(await cache.get(windlineId)).toEqual(value);
    expect(await readdir(cache.directory)).toEqual([
      `${createHash("sha256").update(windlineId).digest("hex")}.json`,
    ]);
    expect(await readdir(root)).toEqual(["sessions"]);

    const staleTime = new Date(Date.now() - 3 * 24 * 60 * 60 * 1_000);
    await utimes(join(cache.directory, `${createHash("sha256").update(windlineId).digest("hex")}.json`), staleTime, staleTime);
    await cache.prune();
    expect(await cache.get(windlineId)).toBeUndefined();
    expect(await readdir(cache.directory)).toEqual([]);
  });

  test("rejects invalid records and TTL settings", async () => {
    const cache = new SessionCache(await makeRoot());
    await expect(cache.set("bad", { ...baseRecord(), nativeSessionId: "" })).rejects.toThrow("Invalid session cache record");
    await expect(cache.set("bad-window", { ...baseRecord(), contextWindow: 0 })).rejects.toThrow("Invalid session cache record");
    expect(() => new SessionCache("/tmp/cache", 0)).toThrow("ttlDays");
    expect(() => new SessionCache("/tmp/cache", 366)).toThrow("ttlDays");
  });
});

describe("session compatibility", () => {
  const compatibility = compatibilityKey({
    model: "swe-2-1-medium",
    cwd,
    authKey: "non-secret-fingerprint",
    systemPromptHash: "system-hash",
    tools: [],
    allowNativeTools: false,
  });

  test("rejects changed, reordered, or middle-inserted covered history", () => {
    const a = entry("a");
    const b = entry("b", "assistant", "answer", { seq: 2 });
    const c = entry("c", "user", "next", { seq: 3 });
    const record = baseRecord("opaque-123", {
      compatibility,
      coverage: [a, b].map((item) => ({ id: item.id, hash: item.hash, imported: true })),
    });
    expect(canResume(record, handoff([a, b, c], "c", "next-run"), compatibility)).toBe(true);
    expect(canResume(record, handoff([a, { ...b, hash: "changed" }, c], "c", "next-run"), compatibility)).toBe(false);
    expect(canResume(record, handoff([b, a, c], "c", "next-run"), compatibility)).toBe(false);
    expect(canResume(record, handoff([a, entry("middle"), b, c], "c", "next-run"), compatibility)).toBe(false);
  });

  test("isolates the native session across model, auth, workspace, prompt, and tool changes", () => {
    const base = { model: "swe-2-1-medium", cwd, authKey: "auth-a", systemPromptHash: "prompt-a", tools: [], allowNativeTools: false };
    const original = compatibilityKey(base);
    expect(compatibilityKey({ ...base, model: "swe-2-1-high" })).not.toBe(original);
    expect(compatibilityKey({ ...base, authKey: "auth-b" })).not.toBe(original);
    expect(compatibilityKey({ ...base, cwd: "/workspace/other" })).not.toBe(original);
    expect(compatibilityKey({ ...base, systemPromptHash: "prompt-b" })).not.toBe(original);
    expect(compatibilityKey({ ...base, tools: [{ name: "lookup" }] })).not.toBe(original);
  });

  test("changes compatibility version so sessions pinned to the old ask mode are rebuilt", async () => {
    const args = {
      model: "swe-2-1-medium",
      cwd,
      authKey: "auth-a",
      systemPromptHash: createHash("sha256").update([WINDLINE_SYSTEM_INSTRUCTIONS, "", ""].join("\u0000"), "utf8").digest("hex"),
      tools: [],
      allowNativeTools: false,
    };
    const priorCompatibility = legacyCompatibilityKey(args);
    const root = await makeRoot();
    const value = handoff([
      entry("earlier", "user", "canonical history from before the mode change"),
      entry("current", "user", "continue", { seq: 2 }),
    ], "current", "run-new");
    const cache = new SessionCache(root);
    await cache.set(value.sessionId, baseRecord("ask-pinned-native-session", { compatibility: priorCompatibility }));

    const prepared = await prepareTurn({ dataDir: root, cwd, authKey: "auth-a", req: request(value), opts: {} });
    expect(prepared.resume).toBeUndefined();
    expect(textContent(prepared.content)).toContain("canonical history from before the mode change");
    expect(await cache.get(value.sessionId)).toBeUndefined();
    await prepared.close();
  });
});

describe("prepareTurn", () => {
  test("starts with Windline instructions, commits an opaque ID, and resumes with only uncovered history", async () => {
    const root = await makeRoot();
    const previous = entry("previous", "user", "remember the blue folder", {
      parts: [{ type: "text", text: "remember the blue folder" }, { type: "reasoning", text: "private thought" }],
      origin: { provider: "windline-codex", model: "gpt-test" },
    });
    const current = entry("input-1", "user", "/context", { seq: 2 });
    const firstHandoff = handoff([previous, current], current.id, "run-1");
    const first = await prepareTurn({ dataDir: root, cwd, authKey: "auth-a", req: request(firstHandoff, { systemPrompt: "Caller instructions" }), opts: {} });
    const firstText = textContent(first.content);

    expect(first.resume).toBeUndefined();
    expect(first.content[0]?.type).toBe("text");
    expect(first.content[0]?.type === "text" && first.content[0].text).toContain("[Windline system instructions]");
    expect(firstText).toContain("remember the blue folder");
    expect(firstText).not.toContain("private thought");
    expect(first.content.at(-1)).toMatchObject({ type: "text" });
    await first.commit("server:opaque/session ID / not a UUID", 1_200, 200_000);
    await first.close();

    const answer = entry("answer-1", "assistant", "first answer", {
      seq: 3,
      origin: { provider, model: "swe-2-1-medium", runId: "run-1" },
    });
    const foreign = entry("foreign", "assistant", "outside update", {
      seq: 4,
      origin: { provider: "windline-codex", model: "gpt-test" },
    });
    const nextInput = entry("input-2", "user", "/context", { seq: 5 });
    const next = handoff([previous, current, answer, foreign, nextInput], nextInput.id, "run-2");
    const resumed = await prepareTurn({ dataDir: root, cwd, authKey: "auth-a", req: request(next, { systemPrompt: "Caller instructions" }), opts: {} });

    expect(resumed.resume).toBe("server:opaque/session ID / not a UUID");
    expect(textContent(resumed.content)).toContain("outside update");
    expect(textContent(resumed.content)).toContain("User message:\n/context");
    expect(textContent(resumed.content)).not.toContain("[Windline system instructions]");
    expect(textContent(resumed.content)).not.toContain("first answer");
    expect(textContent(resumed.content)).not.toContain("remember the blue folder");
    await resumed.close();
  });

  test("fallback rebuilds from full canonical history and failed turns invalidate warm cache", async () => {
    const root = await makeRoot();
    const old = entry("old", "user", "old request");
    const current = entry("current", "user", "first request", { seq: 2 });
    const firstHandoff = handoff([old, current], current.id, "run-1");
    const first = await prepareTurn({ dataDir: root, cwd, authKey: "auth-a", req: request(firstHandoff), opts: {} });
    await first.commit("opaque-native-session");
    await first.close();

    const ownAnswer = entry("own-answer", "assistant", "Devin answer", {
      seq: 3,
      origin: { provider, model: "swe-2-1-medium", runId: "run-1" },
    });
    const foreign = entry("foreign", "assistant", "foreign update", { seq: 4 });
    const nextInput = entry("next", "user", "continue", { seq: 5 });
    const next = handoff([old, current, ownAnswer, foreign, nextInput], nextInput.id, "run-2");
    const warm = await prepareTurn({ dataDir: root, cwd, authKey: "auth-a", req: request(next), opts: {} });
    expect(warm.resume).toBe("opaque-native-session");
    const fallback = await warm.fallback();
    expect(textContent(fallback.content)).toContain("old request");
    expect(textContent(fallback.content)).toContain("Devin answer");
    expect(textContent(fallback.content)).toContain("foreign update");
    expect(textContent(fallback.content)).toContain("[Windline system instructions]");
    expect(await new SessionCache(root).get(next.sessionId)).toBeUndefined();
    await warm.close();

    const second = await prepareTurn({ dataDir: root, cwd, authKey: "auth-a", req: request(firstHandoff), opts: {} });
    await second.commit("opaque-native-session-2");
    await second.close();
    const failed = await prepareTurn({ dataDir: root, cwd, authKey: "auth-a", req: request(next), opts: {} });
    expect(failed.resume).toBe("opaque-native-session-2");
    await failed.close();
    expect(await new SessionCache(root).get(next.sessionId)).toBeUndefined();
    const retry = await prepareTurn({ dataDir: root, cwd, authKey: "auth-a", req: request(next), opts: {} });
    expect(retry.resume).toBeUndefined();
    expect(textContent(retry.content)).toContain("old request");
    await retry.close();
  });

  test("aborting a pending attachment read releases the session lock", async () => {
    const root = await makeRoot();
    const current = entry("current", "user", "image", {
      parts: [{ type: "text", text: "image" }, { type: "attachment_ref", attachmentId: "stuck", kind: "image", mimeType: "image/png", sizeBytes: 1 }],
    });
    const value = handoff([current], current.id, "run-abort");
    const controller = new AbortController();
    const pending = prepareTurn({
      dataDir: root,
      cwd,
      authKey: "auth-a",
      req: request(value),
      opts: { signal: controller.signal, attachments: { read: async () => new Promise(() => undefined) } },
    });
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });

    const recovered = await prepareTurn({
      dataDir: root,
      cwd,
      authKey: "auth-a",
      req: request(value),
      opts: { attachments: { read: async () => ({ data: "aW1n", mimeType: "image/png" }) } },
    });
    expect(textContent(recovered.content)).toContain("User message:\nimage");
    await recovered.close();
  });
});
