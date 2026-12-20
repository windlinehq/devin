import type { InferenceRunRequest, ModelInfo } from "@windline/sdk";
import { DevinError } from "./errors.js";
import { runDevinCommand, type AuthResolution } from "./auth.js";

type CatalogVariant = {
  model_uid?: unknown;
  label?: unknown;
  max_context_tokens?: unknown;
  max_output_tokens?: unknown;
  cost_tier?: unknown;
  is_new?: unknown;
  is_beta?: unknown;
  [key: string]: unknown;
};

type CatalogFamily = {
  family_label?: unknown;
  family_uid?: unknown;
  slug?: unknown;
  aliases?: unknown;
  variants?: unknown;
};

type ModelRequest = Pick<InferenceRunRequest, "model" | "effort" | "fast">;

export type ResolvedDevinModel = {
  /** Concrete catalog UID passed to `devin --model`. */
  id: string;
  contextWindow?: number;
  /** Model option value exposed by the Devin ACP session. */
  modelValue: string;
  thoughtLevel?: string;
  speed?: string;
  /** Valid same-family ACP model option values, for config option validation. */
  modelOptions: string[];
};

const PROCESS_MODEL_ARGS = ["--process-model", "in-process"] as const;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const SWE_21_UID = "swe-2-1";

const KNOWN_ACP_MODEL_OPTIONS: Record<string, readonly string[]> = {
  "swe-2-1": ["swe-2-1-medium", "swe-2-1-priority"],
  "swe-2": ["swe-2-high", "swe-2-medium-priority"],
  "glm-5-3": ["glm-5-3-max"],
  "claude-fable-5-1": ["claude-fable-5-1-medium"],
  "gemini-4-neon": ["gemini-4-neon-high"],
};

const PRIMARY_ACP_MODEL_VALUE: Record<string, string> = {
  "swe-2-1": "swe-2-1-medium",
  "swe-2": "swe-2-high",
  "glm-5-3": "glm-5-3-max",
  "claude-fable-5-1": "claude-fable-5-1-medium",
  "gemini-4-neon": "gemini-4-neon-high",
};

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => typeof item === "string" && item.trim() ? [item.trim()] : []);
}

function normalized(value: string): string {
  return value.trim().toLowerCase();
}

function familyModelOptions(
  familyUid: string,
  variants: readonly CatalogVariant[],
  selected: CatalogVariant,
): string[] {
  const selectedId = typeof selected.model_uid === "string" ? selected.model_uid : "";
  if (familyUid === SWE_21_UID && selectedId === "swe-2-1-low") return ["swe-2-1-medium"];
  const selectedTraits = variantTraits(selectedId);
  const selectedTier = typeof selected.cost_tier === "string" ? selected.cost_tier : undefined;
  const known = KNOWN_ACP_MODEL_OPTIONS[familyUid];
  if (known) {
    const priorityTier = selectedTraits.priority || /priority/i.test(selectedTier ?? "");
    const tierOptions = known.filter((option) => {
      const optionVariant = variants.find((variant) => variant.model_uid === option);
      const optionIsPriority = /-priority$/.test(option) || /priority/i.test(String(optionVariant?.cost_tier ?? ""));
      if (priorityTier) return optionIsPriority;
      if (optionIsPriority) return false;
      if (optionVariant && selectedTier) return optionVariant.cost_tier === selectedTier;
      return true;
    });
    if (tierOptions.length) return [...tierOptions];

    const standard = known.filter((option) => !/-priority$/.test(option));
    if (selectedTraits.speed && standard.length) return [standard[0]!];
    return [selectedId || standard[0] || known[0]!];
  }

  const sameTier = variants.filter((variant) => variant.cost_tier === selected.cost_tier);
  const sameTierIds = sameTier.flatMap((variant) => typeof variant.model_uid === "string" ? [variant.model_uid] : []);
  const base = sameTierIds.find((id) => normalized(id) === normalized(`${familyUid}-medium`))
    ?? sameTierIds.find((id) => normalized(id) === normalized(familyUid));
  if (selectedTraits.speed) {
    const familyBase = variants.find((variant) => variant.model_uid === `${familyUid}-medium`);
    return [typeof familyBase?.model_uid === "string" ? familyBase.model_uid : selectedId];
  }
  if (selectedTraits.priority) return [selectedId];
  return [base ?? selectedId];
}

function mapCatalog(catalog: unknown): ModelInfo[] {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) {
    throw new DevinError("provider_error", "Devin returned an invalid model catalog.", false);
  }
  const families = (catalog as { families?: unknown }).families;
  if (!Array.isArray(families)) {
    throw new DevinError("provider_error", "Devin returned an invalid model catalog.", false);
  }

  const mapped: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const familyValue of families) {
    if (!familyValue || typeof familyValue !== "object" || Array.isArray(familyValue)) continue;
    const family = familyValue as CatalogFamily;
    const familyUid = typeof family.family_uid === "string" ? family.family_uid.trim() : "";
    const familyLabel = typeof family.family_label === "string" ? family.family_label.trim() : familyUid;
    const familySlug = typeof family.slug === "string" ? family.slug.trim() : "";
    const aliases = strings(family.aliases);
    if (!familyUid || !Array.isArray(family.variants)) continue;

    const variants = family.variants.filter((variant): variant is CatalogVariant =>
      Boolean(variant && typeof variant === "object" && !Array.isArray(variant)));
    for (const variant of variants) {
      const id = typeof variant.model_uid === "string" ? variant.model_uid.trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label = typeof variant.label === "string" && variant.label.trim() ? variant.label.trim() : id;
      const contextWindow = positiveInteger(variant.max_context_tokens);
      const maxOutputTokens = positiveInteger(variant.max_output_tokens);
      const efforts = EFFORTS.filter((effort) => id === `${familyUid}-${effort}` || id.endsWith(`-${effort}`));
      const modelOptions = familyModelOptions(familyUid, variants, variant);

      mapped.push({
        provider: "windline-devin",
        id,
        label,
        ...(contextWindow ? { contextWindow } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        supportsTools: true,
        supportsStreaming: true,
        supportsStructuredOutput: false,
        ...(Array.isArray(variant.supports_images) ? {} : typeof variant.supports_images === "boolean" ? { supportsImages: variant.supports_images } : {}),
        ...(efforts.length ? { efforts: [...new Set(efforts)] } : {}),
        metadata: {
          familyUid,
          familyLabel,
          ...(familySlug ? { familySlug } : {}),
          aliases,
          modelOptions,
          ...(typeof variant.cost_tier === "string" ? { costTier: variant.cost_tier } : {}),
          ...(typeof variant.is_new === "boolean" ? { isNew: variant.is_new } : {}),
          ...(typeof variant.is_beta === "boolean" ? { isBeta: variant.is_beta } : {}),
        },
      });
    }
  }
  return mapped;
}

export async function fetchModels(auth: AuthResolution, signal?: AbortSignal): Promise<ModelInfo[]> {
  if (signal?.aborted) return [];
  try {
    const result = await runDevinCommand(auth, ["models", "list", "--format", "json", ...PROCESS_MODEL_ARGS], signal);
    if (signal?.aborted) return [];
    let catalog: unknown;
    try {
      catalog = JSON.parse(result.stdout);
    } catch {
      throw new DevinError("provider_error", "Devin returned invalid model catalog JSON.", false);
    }
    return mapCatalog(catalog);
  } catch (error) {
    if (signal?.aborted) return [];
    if (!auth.configured && error instanceof DevinError && error.message === "Devin model discovery failed.") {
      throw new DevinError("auth", "Devin authentication is required. Run `windline plugin devin login`.", false);
    }
    throw error;
  }
}

function metadataString(model: ModelInfo, key: string): string | undefined {
  const value = model.metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function modelFamily(model: ModelInfo): string {
  return metadataString(model, "familyUid") ?? model.id.replace(/-(?:low|medium|high|xhigh|max|priority|low-lightning)$/, "");
}

function familyAliases(models: readonly ModelInfo[]): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const model of models) {
    const familyUid = modelFamily(model);
    aliases.set(normalized(familyUid), familyUid);
    const slug = metadataString(model, "familySlug");
    if (slug) aliases.set(normalized(slug), familyUid);
    const label = metadataString(model, "familyLabel");
    if (label) aliases.set(normalized(label), familyUid);
    const values = model.metadata?.aliases;
    if (Array.isArray(values)) {
      for (const value of values) if (typeof value === "string") aliases.set(normalized(value), familyUid);
    }
  }
  return aliases;
}

function familyModelOptionsFor(model: ModelInfo, familyModels: readonly ModelInfo[]): string[] {
  const stored = model.metadata?.modelOptions;
  if (Array.isArray(stored)) {
    const options = stored.filter((value): value is string => typeof value === "string" && value.length > 0);
    if (options.length) return [...new Set(options)];
  }
  return [...new Set(familyModels.map((item) => item.id))];
}

function variantForEffort(familyModels: readonly ModelInfo[], familyUid: string, effort: string): ModelInfo | undefined {
  const exactUid = `${familyUid}-${effort}`;
  return familyModels.find((model) => normalized(model.id) === normalized(exactUid));
}

function availableEfforts(familyModels: readonly ModelInfo[], familyUid: string): string[] {
  return EFFORTS.filter((effort) => familyModels.some((model) => normalized(model.id) === normalized(`${familyUid}-${effort}`)));
}

function roundedEffort(available: readonly string[], requested: string): string | undefined {
  if (available.length === 0) return undefined;
  const requestedIndex = EFFORTS.indexOf(requested as typeof EFFORTS[number]);
  if (requestedIndex < 0) return undefined;
  return available.find((effort) => EFFORTS.indexOf(effort as typeof EFFORTS[number]) >= requestedIndex)
    ?? available[available.length - 1];
}

function defaultFamilyVariant(familyModels: readonly ModelInfo[], familyUid: string): ModelInfo | undefined {
  const primary = PRIMARY_ACP_MODEL_VALUE[familyUid];
  const standardVariants = familyModels.filter((model) => {
    const traits = variantTraits(model.id);
    return !traits.priority && !traits.speed;
  });
  if (primary) {
    const exact = standardVariants.find((model) => normalized(model.id) === normalized(primary));
    if (exact) return exact;
  }
  return standardVariants.find((model) => normalized(model.id) === normalized(familyUid))
    ?? standardVariants.find((model) => normalized(model.id) === normalized(`${familyUid}-medium`))
    ?? [...standardVariants].sort((left, right) => left.id.localeCompare(right.id))[0];
}

function variantTraits(id: string): { effort?: string; speed?: string; priority: boolean } {
  const match = /-(low|medium|high|xhigh|max)(?:-(lightning|priority))?$/.exec(id);
  const lightning = match?.[2] === "lightning" || /-lightning$/.test(id);
  return {
    ...(match?.[1] ? { effort: match[1] } : {}),
    ...(lightning ? { speed: "ultrafast" } : {}),
    priority: match?.[2] === "priority" || /-priority$/.test(id),
  };
}

function resolveFailure(code: "invalid_request" | "model_not_found", message: string): DevinError {
  return new DevinError(code, message, false);
}

export function resolveModel(models: readonly ModelInfo[], req: ModelRequest): ResolvedDevinModel {
  const requested = typeof req.model === "string" ? req.model.trim() : "";
  if (!requested) throw resolveFailure("invalid_request", "A Devin model must be selected.");

  const normalizedRequested = normalized(requested);
  const exact = models.find((model) => normalized(model.id) === normalizedRequested);
  const familyUid = exact ? modelFamily(exact) : familyAliases(models).get(normalizedRequested);
  const familyModels = familyUid ? models.filter((model) => modelFamily(model) === familyUid) : [];
  if (!familyUid || familyModels.length === 0) {
    throw resolveFailure("model_not_found", `Devin model ${requested} is unavailable.`);
  }

  let selected = exact;
  let selectedEffort: string | undefined;
  if (selected) {
    const traits = variantTraits(selected.id);
    if (req.effort && traits.effort && traits.effort !== req.effort) {
      throw resolveFailure("invalid_request", "The selected Devin model conflicts with the requested reasoning effort.");
    }
    if (traits.effort) {
      selectedEffort = traits.effort;
    } else if (req.effort) {
      const rounded = roundedEffort(availableEfforts(familyModels, familyUid), req.effort);
      if (rounded) {
        if (!traits.priority && !traits.speed) selected = variantForEffort(familyModels, familyUid, rounded) ?? selected;
        selectedEffort = rounded;
      }
    }
  } else if (req.effort) {
    const rounded = roundedEffort(availableEfforts(familyModels, familyUid), req.effort);
    selected = rounded ? variantForEffort(familyModels, familyUid, rounded) : defaultFamilyVariant(familyModels, familyUid);
    selectedEffort = rounded;
    if (!selected) {
      throw resolveFailure("model_not_found", `Devin model family ${requested} is unavailable.`);
    }
  } else {
    selected = defaultFamilyVariant(familyModels, familyUid);
  }

  if (!selected) throw resolveFailure("model_not_found", `Devin model ${requested} is unavailable.`);

  const allOptions = familyModelOptionsFor(selected, familyModels);
  const primaryValue = PRIMARY_ACP_MODEL_VALUE[familyUid];
  const isSwe21Low = familyUid === SWE_21_UID && selected.id === "swe-2-1-low";
  const traits = variantTraits(selected.id);
  if (isSwe21Low && req.fast === true) {
    throw resolveFailure("invalid_request", "SWE-2.1 Low uses standard speed and cannot be combined with fast mode.");
  }
  if (traits.speed === "ultrafast" && req.fast === false) {
    throw resolveFailure("invalid_request", "The selected Devin model requires ultrafast speed.");
  }
  const modelValue = isSwe21Low
    ? "swe-2-1-medium"
    : allOptions.find((value) => normalized(value) === normalized(selected.id))
      ?? (primaryValue && allOptions.some((value) => normalized(value) === normalized(primaryValue)) ? primaryValue : undefined)
      ?? allOptions.find((value) => normalized(value) === normalized(`${familyUid}-medium`))
      ?? allOptions.find((value) => !/-priority$/.test(value))
      ?? selected.id;

  const thoughtLevel = isSwe21Low ? "low" : selectedEffort;
  const speed = isSwe21Low ? "standard" : traits.speed ?? (req.fast ? "ultrafast" : "standard");

  // For SWE-2.1 Low, Devin's ACP selects the Medium model option and applies the Low level separately.
  return {
    id: selected.id,
    ...(selected.contextWindow ? { contextWindow: selected.contextWindow } : {}),
    modelValue,
    ...(thoughtLevel ? { thoughtLevel } : {}),
    speed,
    // The runtime can validate the selected option without allowing a same-family tier change.
    modelOptions: [modelValue],
  };
}
