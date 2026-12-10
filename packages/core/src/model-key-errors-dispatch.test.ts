import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { markOfflineTestFetch } from "./test-fetch-mark.js";
import type { ModelRequest } from "./types.js";

// A route that needs a key refuses before it sends anything when none is set; a key the vendor refuses is
// named with the vendor and its reason; each message links to its own section of the troubleshooting page.
// Deterministic fixtures: injected fetch, fake keys, no network.

// The repository page the published docs page is built from.
const PAGE = "docs/public-docs/help/troubleshooting/models-and-keys.md";
const URL_BASE = "https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys";
const MISSING = `${URL_BASE}#no-api-key`;
const REFUSED = `${URL_BASE}#the-model-provider-refused-the-key-401-or-403`;

const request = (model: string): ModelRequest =>
  ({ agent: { name: "a", instructions: "", model }, messages: [{ role: "user", content: "hi" }], tools: [] }) as unknown as ModelRequest;

function spy(reply: () => Response = () => new Response("{}", { status: 401 })): { fetch: typeof fetch; calls: () => number } {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return reply();
  }) as typeof fetch;
  return { fetch: fetchImpl, calls: () => calls };
}

async function rejection(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error("the call did not fail");
}

const KEYED = [
  ["anthropic:claude-sonnet-4-6", "anthropic", "ANTHROPIC_API_KEY"],
  ["claude:claude-sonnet-4-6", "anthropic", "ANTHROPIC_API_KEY"],
  ["openai:gpt-4o-mini", "openai", "OPENAI_API_KEY"],
  ["groq:llama-3.3-70b", "groq", "GROQ_API_KEY"],
  ["together:meta-llama/Llama-3.3-70B-Instruct-Turbo", "together", "TOGETHER_API_KEY or TOGETHER_AI_API_KEY"]
] as const;

describe("with no key, a route that needs one sends nothing", () => {
  for (const [spec, vendor, envVar] of KEYED) {
    it(`${spec}: generate() makes no call and says which variable to set`, async () => {
      const vendorFetch = spy();
      const provider = core.createProviderFromModel(spec, { env: {}, fetch: vendorFetch.fetch, retry: false });
      const error = await rejection(() => provider.generate(request(spec)));
      expect(vendorFetch.calls()).toBe(0);
      expect(error).toBeInstanceOf(ModelProviderHttpError);
      expect((error as ModelProviderHttpError).message).toBe(`No API key for ${vendor}. Set ${envVar} and run again. See ${MISSING}.`);
      expect((error as ModelProviderHttpError).status).toBe(401);
      expect((error as ModelProviderHttpError).metadata).toEqual({ dispatched: false });
      expect(core.isTransientModelError(error)).toBe(false);
    });
  }

  it("stream() makes no call either", async () => {
    const vendorFetch = spy();
    const provider = core.createProviderFromModel("anthropic:claude-sonnet-4-6", { env: {}, fetch: vendorFetch.fetch, retry: false });
    const error = await rejection(async () => {
      for await (const _event of provider.stream!(request("anthropic:claude-sonnet-4-6"))) {
        /* drain */
      }
    });
    expect(vendorFetch.calls()).toBe(0);
    expect((error as Error).message).toBe(`No API key for anthropic. Set ANTHROPIC_API_KEY and run again. See ${MISSING}.`);
  });

  it("with the default retry on, it is not sent again", async () => {
    const vendorFetch = spy();
    const provider = core.createProviderFromModel("openai:gpt-4o-mini", { env: {}, fetch: vendorFetch.fetch });
    await rejection(() => provider.generate(request("openai:gpt-4o-mini")));
    expect(vendorFetch.calls()).toBe(0);
  });
});

describe("routes that work without a key still send", () => {
  it("a local server route (ollama:) with no key", async () => {
    const local = spy(() => Response.json({ message: { role: "assistant", content: "ok" }, done: true }));
    const provider = core.createProviderFromModel("ollama:llama3.2", { env: { OLLAMA_HOST: "http://127.0.0.1:11434" }, fetch: local.fetch, retry: false });
    await provider.generate(request("ollama:llama3.2")).catch(() => undefined);
    expect(local.calls()).toBe(1);
  });

  it("a provider built on a custom base URL with no key", async () => {
    const custom = spy();
    const provider = new core.ChatCompletionsCompatibleProvider({ id: "custom", model: "m", baseUrl: "http://127.0.0.1:9/v1", fetch: custom.fetch });
    await provider.generate(request("custom")).catch(() => undefined);
    expect(custom.calls()).toBe(1);
  });

  it("a recorded replay with no key answers the call", async () => {
    const replay = spy();
    const provider = core.createProviderFromModel("openai:gpt-4o-mini", { env: {}, fetch: markOfflineTestFetch(replay.fetch), retry: false });
    await provider.generate(request("openai:gpt-4o-mini")).catch(() => undefined);
    expect(replay.calls()).toBe(1);
  });
});

/** A vendor that refuses every call with `status` and `message` in its own error format. */
function refusing(status: number, message: string): typeof fetch {
  return (async () => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message } }), { status })) as typeof fetch;
}

describe("a refused key names the vendor and its reason", () => {
  it.each([
    ["anthropic:claude-sonnet-4-6", "Anthropic", "ANTHROPIC_API_KEY", 401],
    ["openai:gpt-4o-mini", "OpenAI", "OPENAI_API_KEY", 403],
    ["groq:llama-3.3-70b", "Groq", "GROQ_API_KEY", 401]
  ] as const)("%s", async (spec, label, envVar, status) => {
    const provider = core.createProviderFromModel(spec, { env: { [envVar]: "fake-key-for-route" }, fetch: refusing(status, "invalid x-api-key"), retry: false });
    const error = await rejection(() => provider.generate(request(spec)));
    expect((error as Error).message).toBe(`${label} refused the key (${status}: invalid x-api-key). Set ${envVar} to a valid key and run again. See ${REFUSED}.`);
    expect((error as ModelProviderHttpError).status).toBe(status);
  });

  it("a key fragment the vendor echoes in its reason is masked, and the reason is cut to 120 characters", async () => {
    const planted = "sk-ant-PLANTED-7f3a9c1e5b2d4f60";
    const reason = `invalid x-api-key: ${planted.slice(0, 19)}… ${"and more words ".repeat(20)}`;
    const provider = core.createProviderFromModel("anthropic:claude-sonnet-4-6", {
      env: { ANTHROPIC_API_KEY: planted },
      fetch: refusing(401, reason),
      retry: false
    });
    const error = await rejection(() => provider.generate(request("anthropic:claude-sonnet-4-6")));
    const message = (error as Error).message;
    expect(message).not.toContain("PLANTED");
    expect(inspect(error, { depth: 5 })).not.toContain("PLANTED");
    const shown = /^Anthropic refused the key \(401: (.*)\)\. Set ANTHROPIC_API_KEY/.exec(message)?.[1];
    expect(shown).toBeDefined();
    expect(shown!.startsWith("invalid x-api-key: ")).toBe(true);
    expect(shown!.length).toBeLessThanOrEqual(120);
  });

  it("a reply with no message field gives the status alone", async () => {
    const provider = core.createProviderFromModel("openai:gpt-4o-mini", {
      env: { OPENAI_API_KEY: "fake-key-for-route" },
      fetch: (async () => new Response("denied", { status: 401 })) as typeof fetch,
      retry: false
    });
    const error = await rejection(() => provider.generate(request("openai:gpt-4o-mini")));
    expect((error as Error).message).toBe(`OpenAI refused the key (401). Set OPENAI_API_KEY to a valid key and run again. See ${REFUSED}.`);
  });
});

describe("each message links to a section that exists", () => {
  const page = readFileSync(new URL("../../../" + PAGE, import.meta.url), "utf8");
  const anchors = new Set(
    page
      .split("\n")
      .filter((line) => /^#{2,3} /.test(line))
      .map((line) =>
        line
          .replace(/^#+ /, "")
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\s-]/gu, "")
          .replace(/\s/g, "-")
      )
  );
  it.each([MISSING, REFUSED])("%s", (link) => {
    expect(anchors.has(link.split("#")[1]!)).toBe(true);
  });
  it("the link is the published page the repository page builds to", () => {
    expect(URL_BASE).toBe(`https://docs.futureagi.com/docs/omega/${PAGE.replace(/^docs\/public-docs\//, "").replace(/\.md$/, "")}`);
  });
  it("the old no-key anchor still resolves", () => {
    expect(page.split("\n")).toContain('<a id="no-api-key-for-openai"></a>');
  });
});
