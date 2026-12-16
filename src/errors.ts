import type { InferenceError, InferenceErrorCode } from "@windline/sdk";

export class DevinError extends Error {
  readonly inferenceError: InferenceError;

  constructor(code: InferenceErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "DevinError";
    this.inferenceError = { code, message, retryable };
  }
}

export class AcpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpRpcError";
  }
}

const knownCodes = new Set<InferenceErrorCode>([
  "context_overflow",
  "rate_limit",
  "auth",
  "permission_denied",
  "model_not_found",
  "invalid_request",
  "cancelled",
  "provider_unavailable",
  "provider_error",
]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function safeMessage(code: InferenceErrorCode): string {
  switch (code) {
    case "context_overflow": return "The request exceeds Devin's context window.";
    case "rate_limit": return "Devin is rate limited. Retry the request later.";
    case "auth": return "Devin authentication is unavailable or failed.";
    case "permission_denied": return "Devin or Windline denied this operation.";
    case "model_not_found": return "The selected Devin model or configuration is unavailable.";
    case "invalid_request": return "Devin rejected the inference request.";
    case "cancelled": return "The Devin request was cancelled.";
    case "provider_unavailable": return "The Devin ACP process is unavailable.";
    default: return "Devin inference failed.";
  }
}

export function isMissingSessionLoad(error: unknown): boolean {
  if (error instanceof AcpRpcError) {
    return error.code === -32016 || error.code === -32002 || /session not found|resource not found/i.test(error.message);
  }
  if (!isObject(error)) return false;
  const code = typeof error.code === "number" ? error.code : undefined;
  const message = typeof error.message === "string" ? error.message : "";
  return code === -32016 || code === -32002 || /session not found|resource not found/i.test(message);
}

export function toInferenceError(error: unknown, signalAborted = false): InferenceError {
  if (signalAborted || (error instanceof Error && error.name === "AbortError")) {
    return { code: "cancelled", message: safeMessage("cancelled"), retryable: false };
  }
  if (error instanceof DevinError) return error.inferenceError;

  if (error instanceof AcpRpcError) {
    const message = error.message.toLowerCase();
    const data = isObject(error.data) ? error.data : {};
    const retryAfterMs = typeof data.retryAfterMs === "number" && Number.isFinite(data.retryAfterMs) && data.retryAfterMs >= 0
      ? data.retryAfterMs
      : undefined;
    let code: InferenceErrorCode = "provider_error";
    let retryable = false;
    if (error.code === -32000 || /authentication required|not authenticated/i.test(message)) {
      code = "auth";
    } else if (error.code === -32003 || error.code === -32004 || /rate limit|quota exceeded|overloaded/i.test(message)) {
      code = "rate_limit";
      retryable = true;
    } else if (error.code === -32800) {
      code = "cancelled";
    } else if (error.code === -32602 || error.code === -32600) {
      code = /model/i.test(message) ? "model_not_found" : "invalid_request";
    } else if (/context window|context length|prompt.{0,24}too long|too many tokens/i.test(message)) {
      code = "context_overflow";
    } else if (/permission denied|forbidden|access denied/i.test(message)) {
      code = "permission_denied";
    }
    return {
      code,
      message: safeMessage(code),
      retryable,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      providerCode: String(error.code),
    };
  }

  if (isObject(error) && (isObject(error.inferenceError) || error.name === "InferenceError")) {
    const candidate = isObject(error.inferenceError) ? error.inferenceError : error;
    if (typeof candidate.code === "string" && knownCodes.has(candidate.code as InferenceErrorCode)) {
      const code = candidate.code as InferenceErrorCode;
      return {
        code,
        message: typeof candidate.message === "string" ? candidate.message : safeMessage(code),
        retryable: candidate.retryable === true,
        ...(typeof candidate.retryAfterMs === "number" && Number.isFinite(candidate.retryAfterMs) && candidate.retryAfterMs >= 0
          ? { retryAfterMs: candidate.retryAfterMs }
          : {}),
        ...(typeof candidate.providerCode === "string" ? { providerCode: candidate.providerCode.slice(0, 128) } : {}),
      };
    }
  }

  if (isObject(error)) {
    const code = typeof error.code === "string" ? error.code : "";
    if (code === "ENOENT" || /spawn .+\benoent\b|executable.*not found/i.test(String(error.message ?? ""))) {
      return {
        code: "provider_unavailable",
        message: safeMessage("provider_unavailable"),
        retryable: true,
      };
    }
  }
  return { code: "provider_error", message: safeMessage("provider_error"), retryable: true };
}
