import { describe, expect, it } from "bun:test";
import { AcpRpcError, DevinError, isMissingSessionLoad, toInferenceError } from "../src/errors.js";
import { validateRequest } from "../src/validation.js";

describe("Devin error mapping", () => {
  it("exposes DevinError with the public inference code and retryability", () => {
    const error = new DevinError("provider_unavailable", "Try again.", true);
    expect(error.name).toBe("DevinError");
    expect(error.inferenceError).toEqual({
      code: "provider_unavailable",
      message: "Try again.",
      retryable: true,
    });
  });

  it("classifies ACP auth, quota, cancellation, and context failures without leaking provider text", () => {
    expect(toInferenceError(new AcpRpcError(-32000, "Authentication required: token details"))).toMatchObject({ code: "auth", retryable: false });
    expect(toInferenceError(new AcpRpcError(-32003, "Quota exceeded", { retryAfterMs: 5000 }))).toMatchObject({ code: "rate_limit", retryable: true, retryAfterMs: 5000 });
    expect(toInferenceError(new AcpRpcError(-32800, "Request cancelled"))).toMatchObject({ code: "cancelled", retryable: false });
    const overflow = toInferenceError(new AcpRpcError(-32603, "The context window is full"));
    expect(overflow.code).toBe("context_overflow");
    expect(overflow.message).not.toContain("full");
  });

  it("recognizes Devin's missing-session load errors for the one safe retry", () => {
    expect(isMissingSessionLoad(new AcpRpcError(-32016, "Session not found"))).toBe(true);
    expect(isMissingSessionLoad(new AcpRpcError(-32602, "Invalid model"))).toBe(false);
  });
});

describe("Devin request validation", () => {
  it("accepts a valid one-shot text request", () => {
    expect(() => validateRequest({
      model: "swe-2-1-low",
      messages: [{ id: "message-1", role: "user", parts: [{ type: "text", text: "/context" }] }],
    })).not.toThrow();
  });

  it("rejects malformed requests and unsupported inline media in handoffs", () => {
    expect(() => validateRequest({ model: "swe-2-1-low", messages: [] })).toThrow(DevinError);
    expect(() => validateRequest({
      model: "swe-2-1-low",
      handoff: {
        version: 1,
        sessionId: "session-1",
        target: { provider: "windline-devin", model: "swe-2-1-low" },
        entries: [{
          id: "entry-1", seq: 1, role: "user", kind: "message", status: "completed", hash: "hash-1", createdAt: 1,
          parts: [{ type: "image", data: "YQ==", mimeType: "image/png" }],
        }],
        input: { fromEntryId: "entry-1" },
        tools: [],
      },
    })).toThrow(DevinError);
  });
});
