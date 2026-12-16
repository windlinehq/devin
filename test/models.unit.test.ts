import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginContext } from "@windline/sdk";
import { resolveAuth } from "../src/auth.js";
import { fetchModels, resolveModel } from "../src/models.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const catalog = {
  families: [
    {
      family_label: "SWE-2.1",
      family_uid: "swe-2-1",
      slug: "swe-2.1",
      aliases: ["swe 2.1"],
      variants: [
        { model_uid: "swe-2-1-medium", label: "SWE-2.1 Medium", max_context_tokens: 262144, max_output_tokens: 65536, cost_tier: "Free", is_new: false, is_beta: false },
        { model_uid: "swe-2-1-low", label: "SWE-2.1 Low", max_context_tokens: 262144, max_output_tokens: 65536, cost_tier: "Free", is_new: false, is_beta: false },
        { model_uid: "swe-2-1-high", label: "SWE-2.1 High", max_context_tokens: 262144, max_output_tokens: 65536, cost_tier: "Free", is_new: false, is_beta: false },
        { model_uid: "swe-2-1-lightning", label: "SWE-2.1 Lightning", max_context_tokens: 262144, max_output_tokens: 65536, cost_tier: "Extra", is_new: false, is_beta: false },
        { model_uid: "swe-2-1-low-lightning", label: "SWE-2.1 Low Lightning", max_context_tokens: 262144, max_output_tokens: 65536, cost_tier: "Extra", is_new: false, is_beta: false },
        { model_uid: "swe-2-1-priority", label: "SWE-2.1 Priority", max_context_tokens: 262144, max_output_tokens: 65536, cost_tier: "Priority", is_new: false, is_beta: false },
      ],
    },
    {
      family_label: "Sparse Family",
      family_uid: "sparse",
      slug: "sparse-family",
      aliases: [],
      variants: [
        { model_uid: "sparse-low", label: "Sparse Low", max_context_tokens: 4096 },
        { model_uid: "sparse-high", label: "Sparse High", max_context_tokens: 4096 },
      ],
    },
    {
      family_label: "No Effort",
      family_uid: "no-effort",
      slug: "no-effort",
      aliases: [],
      variants: [{ model_uid: "no-effort-v1", label: "No Effort V1", max_context_tokens: 8192 }],
    },
    {
      family_label: "Claude Haiku 5.5",
      family_uid: "claude-haiku-5-5",
      slug: "claude-haiku-5-5",
      aliases: [],
      variants: [
        { model_uid: "claude-haiku-5-5-medium", label: "Claude Haiku 5.5 Medium", max_context_tokens: 200000, cost_tier: "Free" },
        { model_uid: "claude-haiku-5-5-low", label: "Claude Haiku 5.5 Low", max_context_tokens: 200000, cost_tier: "Free" },
        { model_uid: "claude-haiku-5-5-priority", label: "Claude Haiku 5.5 Priority", max_context_tokens: 200000, cost_tier: "Priority" },
      ],
    },
  ],
};

async function loadCatalog() {
  const root = await mkdtemp(join(tmpdir(), "windline-devin-models-"));
  roots.push(root);
  const executable = join(root, "fake-devin");
  const argsPath = join(root, "args.txt");
  const cwdPath = join(root, "cwd.txt");
  const serialized = JSON.stringify(catalog);
  await writeFile(executable, [
    "#!/bin/sh",
    `printf '%s\\n' "$*" > '${argsPath}'`,
    `pwd > '${cwdPath}'`,
    "cat <<'CATALOG'",
    serialized,
    "CATALOG",
    "",
  ].join("\n"), { mode: 0o700 });
  await chmod(executable, 0o700);
  const context = { name: "windline-devin", dataDir: join(root, "plugin-data") } as PluginContext;
  const auth = await resolveAuth(context, { devinPath: executable });
  const models = await fetchModels(auth);
  return { root, context, auth, models, argsPath, cwdPath };
}

describe("Devin model catalog", () => {
  it("reads the JSON catalog in the isolated work directory and maps every variant", async () => {
    const fixture = await loadCatalog();
    expect((await readFile(fixture.argsPath, "utf8")).trim()).toBe("models list --format json --process-model in-process");
    expect((await readFile(fixture.cwdPath, "utf8")).trim()).toBe(fixture.auth.cwd);
    expect(fixture.models.map((model) => model.id)).toContain("swe-2-1-low");
    expect(fixture.models.find((model) => model.id === "swe-2-1-medium")).toMatchObject({
      provider: "windline-devin",
      contextWindow: 262144,
      maxOutputTokens: 65536,
      metadata: {
        familyUid: "swe-2-1",
        familyLabel: "SWE-2.1",
        familySlug: "swe-2.1",
        modelOptions: ["swe-2-1-medium"],
      },
    });
  });

  it("maps SWE-2.1 Low to the Medium ACP model with Low thought and standard speed", async () => {
    const { models } = await loadCatalog();
    expect(resolveModel(models, { model: "swe-2-1-low" })).toEqual({
      id: "swe-2-1-low",
      contextWindow: 262144,
      modelValue: "swe-2-1-medium",
      thoughtLevel: "low",
      speed: "standard",
      modelOptions: ["swe-2-1-medium"],
    });
  });

  it("resolves the SWE-2.1 alias plus Low effort without choosing lightning or priority", async () => {
    const { models } = await loadCatalog();
    expect(resolveModel(models, { model: "swe-2.1", effort: "low" })).toMatchObject({
      id: "swe-2-1-low",
      modelValue: "swe-2-1-medium",
      thoughtLevel: "low",
      speed: "standard",
      modelOptions: ["swe-2-1-medium"],
    });
  });

  it("defaults the SWE-2.1 family to its standard model option", async () => {
    const { models } = await loadCatalog();
    expect(resolveModel(models, { model: "swe-2.1" })).toMatchObject({
      id: "swe-2-1-medium",
      modelValue: "swe-2-1-medium",
      speed: "standard",
      modelOptions: ["swe-2-1-medium"],
    });
  });

  it("rounds sparse effort support upward and ignores effort on families with no effort variants", async () => {
    const { models } = await loadCatalog();
    expect(resolveModel(models, { model: "sparse-family", effort: "medium" })).toMatchObject({
      id: "sparse-high",
      thoughtLevel: "high",
    });
    expect(resolveModel(models, { model: "no-effort", effort: "low" })).toMatchObject({
      id: "no-effort-v1",
      modelValue: "no-effort-v1",
      speed: "standard",
    });
    expect(resolveModel(models, { model: "no-effort", effort: "low" })).not.toHaveProperty("thoughtLevel");
  });

  it("keeps explicit lightning and priority selections explicit", async () => {
    const { models } = await loadCatalog();
    expect(resolveModel(models, { model: "swe-2-1-lightning" })).toMatchObject({
      id: "swe-2-1-lightning",
      modelValue: "swe-2-1-medium",
      speed: "ultrafast",
    });
    expect(resolveModel(models, { model: "swe-2-1-low-lightning" })).toMatchObject({
      id: "swe-2-1-low-lightning",
      modelValue: "swe-2-1-medium",
      thoughtLevel: "low",
      speed: "ultrafast",
    });
    expect(resolveModel(models, { model: "swe-2-1-priority" })).toMatchObject({
      id: "swe-2-1-priority",
      modelValue: "swe-2-1-priority",
      modelOptions: ["swe-2-1-priority"],
    });
    expect(resolveModel(models, { model: "swe-2-1-priority", effort: "low" })).toMatchObject({
      id: "swe-2-1-priority",
      modelValue: "swe-2-1-priority",
      thoughtLevel: "low",
      modelOptions: ["swe-2-1-priority"],
    });
  });

  it("uses same-tier ACP values for ordinary families without a hardcoded primary", async () => {
    const { models } = await loadCatalog();
    expect(resolveModel(models, { model: "claude-haiku-5-5-low" })).toMatchObject({
      id: "claude-haiku-5-5-low",
      modelValue: "claude-haiku-5-5-medium",
      thoughtLevel: "low",
      modelOptions: ["claude-haiku-5-5-medium"],
    });
    expect(resolveModel(models, { model: "claude-haiku-5-5-priority" })).toMatchObject({
      id: "claude-haiku-5-5-priority",
      modelValue: "claude-haiku-5-5-priority",
      modelOptions: ["claude-haiku-5-5-priority"],
    });
  });

  it("rejects a conflicting effort on an exact model selection", async () => {
    const { models } = await loadCatalog();
    expect(() => resolveModel(models, { model: "swe-2-1-low", effort: "high" })).toThrow("conflicts with the requested reasoning effort");
  });

  it("returns an empty list when model discovery is already cancelled", async () => {
    const { auth } = await loadCatalog();
    const controller = new AbortController();
    controller.abort();
    expect(await fetchModels(auth, controller.signal)).toEqual([]);
  });

  it("reports unauthenticated model discovery with a safe login instruction", async () => {
    const root = await mkdtemp(join(tmpdir(), "windline-devin-models-auth-"));
    roots.push(root);
    const executable = join(root, "fake-devin");
    await writeFile(executable, "#!/bin/sh\nprintf '%s\\n' 'Not logged in as private.person@example.test' >&2\nexit 1\n", { mode: 0o700 });
    await chmod(executable, 0o700);
    const auth = await resolveAuth({ name: "windline-devin", dataDir: join(root, "plugin-data") } as PluginContext, { devinPath: executable });

    const error = await fetchModels(auth).catch((value: unknown) => value);
    expect(error).toMatchObject({
      message: "Devin authentication is required. Run `windline plugin devin login`.",
      inferenceError: { code: "auth" },
    });
    expect(String(error)).not.toContain("private.person");
  });

  it("maps a silent model catalog failure in an unconfigured profile to an auth error", async () => {
    const root = await mkdtemp(join(tmpdir(), "windline-devin-models-unauthenticated-"));
    roots.push(root);
    const executable = join(root, "fake-devin");
    await writeFile(executable, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await chmod(executable, 0o700);
    const auth = await resolveAuth({ name: "windline-devin", dataDir: join(root, "plugin-data") } as PluginContext, { devinPath: executable });

    const error = await fetchModels(auth).catch((value: unknown) => value);
    expect(error).toMatchObject({ inferenceError: { code: "auth" } });
    expect(String(error)).toContain("windline plugin devin login");
  });
});
