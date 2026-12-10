// Connect's OpenRouter route keeps the model's catalog limits through the route stamp.
//
// `omega os serve --backend openrouter` builds its provider here: a ChatCompletionsCompatibleProvider for the bare
// OpenRouter id `google/gemini-3.5-flash`, then stamped with the registry route (resolve-selection.ts
// withRouteIdentity). With no models.dev cache the registry lists no OpenRouter model, so the route's limits are
// empty, and the stamp used to replace the provider's own declaration with them: a hard spend budget then sent every
// call, the executed verifier's contract call included, at max_tokens 1,024, which gemini-3.5-flash spends
// thinking. These rows use only names that exist before the fix.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSpendBudgetLedger, type ModelRequest } from "@omega/core";
import { resolveConnectBackend } from "./backend.js";
import { OmegaConnectStore } from "./store.js";

describe("Connect: an OpenRouter route declares its model's catalog limits", () => {
  let home: string;
  beforeEach(() => {
    // An empty profile directory: no models.dev cache, so the registry is the builtin one.
    home = mkdtempSync(path.join(tmpdir(), "omega-backend-route-limits-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const resolve = (model: string) => resolveConnectBackend({
    vendor: "openrouter",
    model,
    store: new OmegaConnectStore({ dir: home, env: {} as NodeJS.ProcessEnv }),
    env: { OPENROUTER_API_KEY: "sk-or-test" } as NodeJS.ProcessEnv,
    fetch: (async () => {
      throw new Error("no request is sent in these rows");
    }) as unknown as typeof fetch
  });

  it("google/gemini-3.5-flash keeps Google's 65,536-token output limit", async () => {
    const result = await resolve("google/gemini-3.5-flash");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.provider.route).toMatchObject({ providerId: "openrouter", modelId: "google/gemini-3.5-flash" });
    expect(result.provider.limits?.outputTokens?.value).toBe(65_536);
  });

  it("a hard budget reserves, and would send, 8,192 output tokens for it, not the flat 1,024", async () => {
    const result = await resolve("google/gemini-3.5-flash");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const request: ModelRequest = {
      agent: { id: "omega-executed-spec-verifier", name: "Verifier", instructions: "Extract.", model: result.provider.id, tools: [] },
      messages: [{ role: "user", content: "TASK SPEC:\nWrite out/report.md." }],
      tools: [],
      modalities: ["text"]
    };
    const ledger = createSpendBudgetLedger({
      policy: {
        mode: "block",
        maxRunTokens: 500_000,
        maxRunUsd: 2,
        priceTable: { [result.provider.id]: { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 } }
      }
    });
    const reservation = await ledger.reserve(result.provider, request);
    expect(reservation.maxOutputTokens).toBe(8_192);
  });

  it("a model the catalog does not know still declares no limit", async () => {
    const result = await resolve("acme/unknown-model-1");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.provider.limits?.outputTokens).toBeUndefined();
    expect(result.provider.limits?.contextTokens).toBeUndefined();
  });
});
