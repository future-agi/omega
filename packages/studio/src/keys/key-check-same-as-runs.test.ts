import { createProviderFromModel } from "@omega/core";
import { describe, expect, it } from "vitest";
import { checkStudioKey } from "./key-check.js";
import { studioProvider } from "./providers.js";

/** A pasted key is checked on the server, and under the path, where the runs send it: neither side reads an address in its own way. */

const KEY = "made-up-key-of-the-gateway";

/** The address each side asks, without the endpoint it adds: `checked` for the key, `run` for a call of the model. */
async function bases(
  vendor: "openai" | "anthropic",
  address: string,
): Promise<{ checked: string[]; run: string[] }> {
  const env = { [vendor === "openai" ? "OPENAI_BASE_URL" : "ANTHROPIC_BASE_URL"]: address };
  const seen: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    seen.push(String(input));
    return Response.json({ error: { message: "This gateway answers nothing." } }, { status: 503 });
  }) as typeof globalThis.fetch;
  const [checkEnd, runEnd] =
    vendor === "openai" ? ["/models", "/responses"] : ["/v1/models", "/v1/messages"];
  const without = (end: string): string[] =>
    seen
      .splice(0)
      .map((url) =>
        url.endsWith(end) ? url.slice(0, -end.length) : `${url} does not end in ${end}`,
      );
  await checkStudioKey(studioProvider(vendor)!, KEY, { fetch, env });
  const checked = without(checkEnd!);
  const model = vendor === "openai" ? "openai:gpt-5.5" : "anthropic:claude-sonnet-5";
  const provider = createProviderFromModel(model, { env, apiKey: KEY, fetch, retry: false });
  await expect(
    provider.generate({ messages: [{ role: "user", content: "hi" }] }),
  ).rejects.toThrow();
  return { checked, run: without(runEnd!) };
}

describe("a key is checked where the runs send it", () => {
  const at = "http://gateway.example:8080";
  it.each([
    ["openai", "https://api.openai.com/v1", ""],
    ["openai", "https://api.openai.com/v1", "  "],
    ["openai", `${at}/v1`, `${at}/v1`],
    ["openai", `${at}/v1`, ` ${at}/v1// `],
    ["openai", `${at}/v1`, `${at}/v1/chat/completions`],
    ["openai", `${at}/v1`, `${at}/v1/chat/completions/`],
    ["openai", `${at}/v1`, `${at}/v1/responses`],
    ["openai", `${at}/v1`, `${at}/v1/responses/`],
    ["openai", at, `${at}/`],
    ["openai", "http://responses", "http://responses"],
    ["openai", "http://responses", "http://responses/responses/"],
    ["openai", "http://chat/completions", "http://chat/completions"],
    ["openai", `${at}/v1?team=a`, `${at}/v1?team=a`],
    ["anthropic", at, at],
    ["anthropic", at, `${at}/v1/`],
    ["anthropic", at, `${at}/v1/messages`],
    ["anthropic", `${at}/claude`, `${at}/claude/v1/messages/`],
  ] as const)("%s at %s with %j", async (vendor, base, address) => {
    expect(await bases(vendor, address)).toEqual({ checked: [base], run: [base] });
  });
});
