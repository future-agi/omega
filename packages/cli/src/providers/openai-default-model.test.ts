import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BUILTIN_ENDPOINTS, builtinModelRegistry, OPENAI_DEFAULT_MODELS } from "@omega/core";
import { describe, expect, it } from "vitest";
import { codeWorkerProviderFromArgs } from "../code-worker-provider-setup.js";
import { GATEWAY_FALLBACK_MODEL } from "../chat/gateway-billed-cost.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";

const source = (file: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${file}`, import.meta.url)), "utf8");

describe("the default OpenAI models have one source", () => {
  it("is what sign-in, chat, the code worker and the gateway use", async () => {
    expect(builtinModelRegistry().endpoint("openai", "api")?.defaultModel).toBe(
      OPENAI_DEFAULT_MODELS.standard,
    );
    expect(VENDOR_PROFILES.openai.defaultModel).toBe(OPENAI_DEFAULT_MODELS.standard);
    expect(GATEWAY_FALLBACK_MODEL).toBe(`openai/${OPENAI_DEFAULT_MODELS.small}`);
    let sent: unknown;
    const worker = await codeWorkerProviderFromArgs([], {
      env: { OPENAI_API_KEY: "test-key" },
      fetch: (async (_url: unknown, init?: RequestInit) => {
        sent = (JSON.parse(String(init?.body)) as { model?: unknown }).model;
        return Response.json({
          id: "r",
          status: "completed",
          output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
          ],
        });
      }) as typeof fetch,
    });
    await worker.generate({
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
    } as never);
    expect(sent).toBe(OPENAI_DEFAULT_MODELS.small);
  });

  // These files cannot import @omega/core, so they repeat the value.
  it.each([
    ["studio-ui/src/story/echo-model.ts", `model: "openai:${OPENAI_DEFAULT_MODELS.small}"`],
    ["hub/template/base/omega.hub.json", `"model": "openai:${OPENAI_DEFAULT_MODELS.small}"`],
    [
      "studio-ui/src/story/echo-model.ts",
      `model: "openrouter:openai/${OPENAI_DEFAULT_MODELS.small}"`,
    ],
    ["sdk/examples/llm-agent.mjs", `process.env.OMEGA_MODEL ?? "${OPENAI_DEFAULT_MODELS.small}"`],
  ])("is repeated unchanged in %s", (file, text) => {
    expect(source(file)).toContain(text);
  });
});

describe("the release's default model check", () => {
  it("reads the registry's defaults from its source as the registry has them", async () => {
    const check = (await import(
      new URL("../../../../scripts/release/default-models.mjs", import.meta.url).href
    )) as {
      registryDefaults(source: string, openai: Readonly<Record<string, string>>): string[];
    };
    const names = BUILTIN_ENDPOINTS.map(
      (endpoint) =>
        `${endpoint.id === "api" ? endpoint.providerId : endpoint.id}:${endpoint.defaultModel}`,
    );
    expect(
      check
        .registryDefaults(
          source("core/src/model-registry/builtin-providers.ts"),
          OPENAI_DEFAULT_MODELS,
        )
        .sort(),
    ).toEqual(names.sort());
  });
});
