import { describe, expect, it } from "vitest";
import { registerKeyHint, withKeyErrorMessage } from "./model-key-hint.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";

// The request-body secrets a provider passes to withKeyErrorMessage are replaced before its mask runs, longest first,
// so neither the mask nor a shorter secret can split one into pieces that survive in the key error.
function keyError(body: Record<string, unknown>): ModelProviderHttpError {
  return new ModelProviderHttpError(`Model provider openai:test-model failed: 401 ${JSON.stringify(body)}`, 401);
}

function texts(error: ModelProviderHttpError): string {
  return `${error.message}\n${String((error.cause as Error | undefined)?.message)}`;
}

describe("withKeyErrorMessage secrets", () => {
  it("replaces a secret before the mask rewrites part of it", () => {
    const provider = registerKeyHint({}, "openai:test-model", ["OPENAI_API_KEY"], true);
    const secret = "alpha-MIDDLE-omega";
    const mask = (text: string): string => text.split("MIDDLE").join("[masked]");
    const error = withKeyErrorMessage(provider, keyError({ error: { message: `Bad token ${secret} sent` } }), mask, [secret]);
    const out = texts(error);
    expect(out).not.toContain("alpha-");
    expect(out).not.toContain("-omega");
    expect(out).toContain("[redacted]");
  });

  it("replaces the longer of two overlapping secrets first", () => {
    const provider = registerKeyHint({}, "openai:test-model", ["OPENAI_API_KEY"], true);
    const error = withKeyErrorMessage(provider, keyError({ error: { message: "Bad token tokenAextra99 sent" } }), (text) => text, ["tokenA", "tokenAextra99"]);
    const out = texts(error);
    expect(out).not.toContain("extra99");
    expect(out).not.toContain("tokenA");
  });

  it("leaves a value shorter than 4 characters alone", () => {
    const provider = registerKeyHint({}, "openai:test-model", ["OPENAI_API_KEY"], true);
    const error = withKeyErrorMessage(provider, keyError({ error: { message: "Bad abc header" } }), (text) => text, ["abc"]);
    expect(texts(error)).toContain("Bad abc header");
  });
});
