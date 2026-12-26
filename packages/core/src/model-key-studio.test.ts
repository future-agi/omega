import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProviderFromModel } from "./index.js";
import type { ModelRequest } from "./types.js";

// Which key a provider sends when the environment changes after it was made. A program's own changes never reach a
// provider it already has; a key given or forgotten in Studio's page does, in Studio's worker alone.
// Deterministic: injected fetch, made-up keys, no network.

const STUDIO_KEYS = Symbol.for("omega.studio.sessionModelKeys");
type StudioKeys = (
  names: readonly string[],
) => { now: string; replaced: ReadonlySet<string> } | undefined;
const slots = globalThis as unknown as Record<symbol, StudioKeys | undefined>;
const VENDORS = [
  ["openai:gpt-4o-mini", "OPENAI_API_KEY"],
  ["anthropic:claude-sonnet-4-6", "ANTHROPIC_API_KEY"],
  ["google:gemini-3.5-flash", "GEMINI_API_KEY"],
  ["groq:llama-3.3-70b", "GROQ_API_KEY"],
  ["openrouter:openai/gpt-4o-mini", "OPENROUTER_API_KEY"],
] as const;
const VARIABLES = [
  ...VENDORS.map(([, name]) => name),
  "ANTHROPIC_AUTH_TOKEN",
  "GOOGLE_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_BASE_URL",
];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of VARIABLES) delete process.env[name];
});
afterEach(() => {
  delete slots[STUDIO_KEYS];
  for (const name of VARIABLES)
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
});

/** Studio's worker with no key given in the page yet. */
const noPageKey: StudioKeys = () => undefined;

/** What Studio's worker answers for a route that reads `name`: the key it left there, and those that key took the place of. */
function studioSays(name: string, now: string, ...replaced: string[]): void {
  slots[STUDIO_KEYS] = (names) =>
    names.includes(name) ? { now, replaced: new Set(replaced) } : undefined;
}

/** A provider for `spec`, and the key each call sent (undefined: the call was refused before anything was sent). */
function made(spec: string, options: Parameters<typeof createProviderFromModel>[1] = {}) {
  let sent: string | undefined;
  const provider = createProviderFromModel(spec, {
    retry: false,
    ...options,
    fetch: (async (_input, init) => {
      const headers = new Headers(init?.headers);
      sent =
        headers.get("x-api-key") ??
        headers.get("authorization")?.replace("Bearer ", "") ??
        "(no key)";
      return new Response(JSON.stringify({ error: { message: "stop here" } }), { status: 401 });
    }) as typeof fetch,
  });
  return async () => {
    sent = undefined;
    const error = await provider
      .generate({
        agent: { name: "a", instructions: "", model: spec },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      } as unknown as ModelRequest)
      .then(
        () => undefined,
        (reason: unknown) => reason as Error,
      );
    return { sent, message: error?.message ?? "" };
  };
}

describe.each([
  ["a program of its own", false],
  ["a project in Studio's worker", true],
] as const)("in %s", (_where, studio) => {
  it.each(VENDORS)(
    "%s: two providers made with two keys each keep their own, also once the variable is gone",
    async (spec, name) => {
      if (studio) slots[STUDIO_KEYS] = noPageKey;
      process.env[name] = "customer-key-a";
      const a = made(spec);
      process.env[name] = "customer-key-b";
      const b = made(spec);
      expect([(await a()).sent, (await b()).sent]).toEqual(["customer-key-a", "customer-key-b"]);
      delete process.env[name];
      expect([(await a()).sent, (await b()).sent]).toEqual(["customer-key-a", "customer-key-b"]);
    },
  );
});

describe("a key given in Studio's page", () => {
  beforeEach(() => {
    slots[STUDIO_KEYS] = noPageKey;
  });

  it.each(VENDORS)(
    "%s: reaches a provider made without one; the next one follows, and a forgotten one is not sent",
    async (spec, name) => {
      const ask = made(spec);
      expect((await ask()).sent).toBeUndefined();
      studioSays(name, "page-key-1", "");
      expect((await ask()).sent).toBe("page-key-1");
      studioSays(name, "page-key-2", "", "page-key-1");
      expect((await ask()).sent).toBe("page-key-2");
      // Made after the key was given, as a project loaded again after a file save is.
      process.env[name] = "page-key-2";
      const later = made(spec);
      expect((await later()).sent).toBe("page-key-2");
      studioSays(name, "", "", "page-key-1", "page-key-2");
      for (const call of [ask, later]) {
        const { sent, message } = await call();
        expect(sent).toBeUndefined();
        expect(message).toMatch(new RegExp(`^No API key for \\w+\\. Set ${name}`));
      }
    },
  );

  it("takes the place of the key omega dev was started with, and gives it back when it is forgotten", async () => {
    process.env.OPENAI_API_KEY = "expired-key";
    const ask = made("openai:gpt-4o-mini");
    studioSays("OPENAI_API_KEY", "page-key", "expired-key");
    expect((await ask()).sent).toBe("page-key");
    studioSays("OPENAI_API_KEY", "expired-key", "expired-key", "page-key");
    expect((await ask()).sent).toBe("expired-key");
  });

  it.each(VENDORS)(
    "%s: is what is sent, never the key that the project's code has put into the variable since",
    async (spec, name) => {
      const shared = made(spec);
      studioSays(name, "page-key", "");
      process.env[name] = "customer-key-b";
      const b = made(spec);
      process.env[name] = "customer-key-c";
      expect([(await shared()).sent, (await b()).sent]).toEqual(["page-key", "customer-key-b"]);
      studioSays(name, "", "", "page-key");
      expect([(await shared()).sent, (await b()).sent]).toEqual([undefined, "customer-key-b"]);
    },
  );

  it("changes neither a key given in the options, nor one the project's code had taken before, nor another environment", async () => {
    process.env.OPENAI_API_KEY = "customer-key-a";
    const a = made("openai:gpt-4o-mini");
    process.env.OPENAI_API_KEY = "customer-key-b";
    const own = made("openai:gpt-4o-mini", { apiKey: "customer-key-b" });
    const none = made("openai:gpt-4o-mini", { env: {} });
    studioSays("OPENAI_API_KEY", "page-key", "");
    expect((await a()).sent).toBe("customer-key-a");
    expect((await own()).sent).toBe("customer-key-b");
    expect((await none()).sent).toBeUndefined();
  });

  it("says that the provider refused the key, not that there is none, when a key from the page is refused", async () => {
    const ask = made("openai:gpt-4o-mini");
    studioSays("OPENAI_API_KEY", "page-key", "");
    expect((await ask()).message).toMatch(/^OpenAI refused the key \(401/);
  });
});
