import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import type { ModelRequest } from "./types.js";

const DOCS = "https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys";

/** The refused-key sentence for `status`: the vendor's name, an optional reason, the variable and the page's refused-key section. */
const refusedPattern = (status: number | string, envVar: string): RegExp =>
  new RegExp(`^[A-Za-z]+ refused the key \\(${status}(: [^)]*)?\\)\\. Set ${envVar} to a valid key and run again\\. See ${DOCS.replace(/[.]/g, "\\.")}#the-model-provider-refused-the-key-401-or-403\\.$`);
const FAKE_KEY = "sk-ant-invalid-walk";

const request = (model: string): ModelRequest =>
  ({ agent: { name: "a", instructions: "", model }, messages: [{ role: "user", content: "hi" }], tools: [] }) as unknown as ModelRequest;

/** A fake vendor that answers every call with `status` and a vendor-shaped error body. */
function fakeVendor(status: number): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "bad key" } }), {
      status,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls: () => calls };
}

async function failure(spec: string, env: Record<string, string>, status: number): Promise<unknown> {
  const vendor = fakeVendor(status);
  const provider = core.createProviderFromModel(spec, { env, fetch: vendor.fetch, retry: false });
  try {
    await provider.generate(request(spec));
  } catch (error) {
    return error;
  }
  throw new Error("the call did not fail");
}

describe("a missing provider key is one plain sentence", () => {
  it.each([
    ["anthropic:claude-sonnet-4-6", "anthropic", "ANTHROPIC_API_KEY"],
    ["openai:gpt-4o-mini", "openai", "OPENAI_API_KEY"],
    ["groq:llama-3.3-70b", "groq", "GROQ_API_KEY"]
  ])("%s", async (spec, vendor, envVar) => {
    const error = await failure(spec, {}, 401);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as ModelProviderHttpError).message).toBe(`No API key for ${vendor}. Set ${envVar} and run again. See ${DOCS}#no-api-key.`);
    expect((error as ModelProviderHttpError).status).toBe(401);
  });
});

describe("a key the provider refuses is one plain sentence with the status", () => {
  it.each([401, 403])("anthropic, status %i", async (status) => {
    const error = await failure("anthropic:claude-sonnet-4-6", { ANTHROPIC_API_KEY: FAKE_KEY }, status);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as ModelProviderHttpError).message).toMatch(refusedPattern(status, "ANTHROPIC_API_KEY"));
    expect((error as ModelProviderHttpError).status).toBe(status);
    expect((error as ModelProviderHttpError).refused).toBe(false);
    expect((error as Error).message).not.toContain(FAKE_KEY);
  });

  it.each([401, 403])("openai, status %i", async (status) => {
    const error = await failure("openai:gpt-4o-mini", { OPENAI_API_KEY: FAKE_KEY }, status);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as ModelProviderHttpError).message).toMatch(refusedPattern(status, "OPENAI_API_KEY"));
    expect((error as ModelProviderHttpError).status).toBe(status);
  });
});
