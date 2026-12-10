import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVertexGeminiProvider, type ModelProvider, type runAgent } from "@omega/core";
import { buildTierSolve } from "./gaia-command.js";
import { resolveModelTiers, type ResolveModelTiersOptions } from "./model-resolver.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function serviceAccountPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "vertex-tier-region-"));
  directories.push(directory);
  const path = join(directory, "sa.json");
  // Construction is lazy; no signing or token exchange is needed for provider identity.
  writeFileSync(path, JSON.stringify({ client_email: "test@example.invalid", private_key: "not-a-real-key" }));
  return path;
}

describe("Vertex fallback tier identity reaches the GAIA solver", () => {
  it.each([
    { location: "us-central1", override: undefined, fallback: false, expected: "vertex:gemini-2.5-flash@us-central1" },
    { location: "us-central1", override: undefined, fallback: true, expected: "vertex:gemini-2.5-flash@us-central1" },
    { location: "global", override: "europe-west1", fallback: false, expected: "vertex:gemini-2.5-flash@europe-west1" },
    { location: "global", override: undefined, fallback: false, expected: "vertex:gemini-2.5-flash" },
    { location: undefined, override: undefined, fallback: false, expected: "vertex:gemini-2.5-flash" },
  ])("selects $expected (location=$location, override=$override, fallback=$fallback)", async ({ location, override, fallback, expected }) => {
    const fetchStub = vi.fn<typeof fetch>(async () => {
      throw new Error("Unexpected network request in provider identity test");
    });
    const vertexFactory = vi.fn<NonNullable<ResolveModelTiersOptions["vertexProviderFactory"]>>((options) =>
      createVertexGeminiProvider({ ...options, fetch: fetchStub })
    );
    const tiers = resolveModelTiers({
      env: {
        GOOGLE_CLOUD_PROJECT: "test-project",
        ...(location !== undefined ? { GOOGLE_CLOUD_LOCATION: location } : {}),
        ...(fallback ? { OPENAI_API_KEY: "test-only" } : {}),
      },
      vertexSaPath: serviceAccountPath(),
      geminiModel: "gemini-2.5-flash",
      ...(override !== undefined ? { vertexLocation: override } : {}),
      vertexProviderFactory: vertexFactory,
      providerFactory: (spec) => ({ id: spec } as ModelProvider),
    });
    // Mirror the exact provider lookup at the runAgent boundary, without inference or network calls.
    const run = vi.fn(async (
      agent: { model: string },
      _question: string,
      options: { providers: readonly ModelProvider[] }
    ) => {
      if (!options.providers.some((provider) => provider.id === agent.model)) {
        throw new Error(`No provider registered for ${agent.model}`);
      }
      return { content: "Paris" };
    });
    const solve = buildTierSolve(tiers, { runAgentFn: run as unknown as typeof runAgent });

    await expect(solve("Capital of France?", { id: "regional-vertex" })).resolves.toEqual({
      answer: "Paris",
      servedBy: "gemini-flash",
    });
    expect(tiers).toHaveLength(fallback ? 2 : 1);
    expect(vertexFactory).toHaveBeenCalledTimes(1);
    expect(vertexFactory.mock.calls[0]?.[0].location).toBe(override ?? location ?? "global");
    expect(tiers[0]?.spec).toBe(expected);
    expect(tiers[0]?.provider.id).toBe(expected);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ model: expected }),
      "Capital of France?",
      { providers: [tiers[0]?.provider] }
    );
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
