import type { ConfigRecord } from "@windline/sdk";
import { OBSERVED_NATIVE_TOOLS, retainedTools } from "./native.js";

export type DevinConfig = {
  devinPath?: string;
  allowNativeTools?: boolean;
  enabled?: boolean;
  minimizeNativeTools?: boolean;
  additionalMinimizeNativeTools?: boolean;
  disabledTools?: string[];
  additionalDisabledTools?: string[];
  readOnlyTools?: string[];
  windlineToolAllowlist?: string;
  handoffTokenCap?: number;
  sessionCacheTtlDays?: number;
};

export type DevinRuntimeOptions = {
  handoffTokenCap: number;
  sessionCacheTtlDays: number;
  enabled: boolean;
  minimizeNativeTools: boolean;
  additionalDisabledTools: string[];
  disabledTools: string[];
  readOnlyTools?: string[];
};

const DEFAULT_HANDOFF_TOKEN_CAP = 16_000;
const DEFAULT_SESSION_CACHE_TTL_DAYS = 30;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const DISABLEABLE_NATIVE_TOOLS = OBSERVED_NATIVE_TOOLS.filter(name => !retainedTools.has(name));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toolNames(text: string): string[] {
  return text.split(/\r?\n/).map(name => name.trim()).filter(Boolean);
}

function assertBoolean(config: Record<string, unknown>, key: string): void {
  const value = config[key];
  if (value !== undefined && typeof value !== "boolean") throw new TypeError(`${key} must be true or false.`);
}

function assertToolList(config: Record<string, unknown>, key: string): string[] | undefined {
  const value = config[key];
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some(name => typeof name !== "string" || !TOOL_NAME.test(name)) ||
      new Set(value).size !== value.length) {
    throw new TypeError(`${key} must contain unique exact tool names.`);
  }
  return value as string[];
}

/** Pure validation for both initial config loads and proposed config edits. */
export function validateDevinConfig(values: ConfigRecord): void {
  if (!isRecord(values)) throw new TypeError("Devin configuration must be an object.");
  const config = values;

  assertBoolean(config, "allowNativeTools");
  assertBoolean(config, "enabled");
  assertBoolean(config, "minimizeNativeTools");
  assertBoolean(config, "additionalMinimizeNativeTools");

  if (config.devinPath !== undefined && (typeof config.devinPath !== "string" || !config.devinPath.trim() || /[\u0000-\u001f\u007f]/.test(config.devinPath))) {
    throw new TypeError("devinPath must be a non-empty executable path without control characters.");
  }
  if (config.handoffTokenCap !== undefined &&
      (!Number.isSafeInteger(config.handoffTokenCap) || (config.handoffTokenCap as number) < 1_024 || (config.handoffTokenCap as number) > 64_000)) {
    throw new TypeError("handoffTokenCap must be from 1,024 to 64,000 tokens.");
  }
  if (config.sessionCacheTtlDays !== undefined &&
      (!Number.isSafeInteger(config.sessionCacheTtlDays) || (config.sessionCacheTtlDays as number) < 1 || (config.sessionCacheTtlDays as number) > 365)) {
    throw new TypeError("sessionCacheTtlDays must be from 1 to 365 days.");
  }

  assertToolList(config, "disabledTools");
  const additionalDisabledTools = assertToolList(config, "additionalDisabledTools");
  const operatorAllowlist = assertToolList(config, "readOnlyTools");
  if (additionalDisabledTools?.some(name => !DISABLEABLE_NATIVE_TOOLS.includes(name as typeof DISABLEABLE_NATIVE_TOOLS[number]))) {
    throw new TypeError("additionalDisabledTools may only contain disableable Devin built-ins.");
  }
  if (config.windlineToolAllowlist !== undefined) {
    const value = config.windlineToolAllowlist;
    if (typeof value !== "string" || value.length > 16_384) {
      throw new TypeError("windlineToolAllowlist must be up to 16,384 characters.");
    }
    const names = toolNames(value);
    if (names.some(name => !TOOL_NAME.test(name)) || new Set(names).size !== names.length) {
      throw new TypeError("windlineToolAllowlist must contain unique exact tool names, one per line.");
    }
    if (operatorAllowlist && names.some(name => !operatorAllowlist.includes(name))) {
      throw new TypeError("windlineToolAllowlist cannot include tools outside the operator allowlist.");
    }
  }
}

export function getDevinRuntimeOptions(config: DevinConfig): DevinRuntimeOptions {
  const operatorDisabled = config.disabledTools ?? [];
  const userDisabled = config.additionalDisabledTools ?? [];
  const disabledTools = [...new Set([...operatorDisabled, ...userDisabled])];
  const requestedTools = config.windlineToolAllowlist === undefined
    ? undefined
    : toolNames(config.windlineToolAllowlist);
  const selectedTools = requestedTools === undefined
    ? config.readOnlyTools
    : config.readOnlyTools === undefined
      ? requestedTools
      : requestedTools.filter(name => config.readOnlyTools!.includes(name));

  return {
    handoffTokenCap: config.handoffTokenCap ?? DEFAULT_HANDOFF_TOKEN_CAP,
    sessionCacheTtlDays: config.sessionCacheTtlDays ?? DEFAULT_SESSION_CACHE_TTL_DAYS,
    enabled: config.enabled ?? true,
    minimizeNativeTools: config.minimizeNativeTools === true || config.additionalMinimizeNativeTools === true,
    additionalDisabledTools: [...userDisabled],
    disabledTools,
    ...(selectedTools === undefined ? {} : { readOnlyTools: [...selectedTools] }),
  };
}
