// Which key Studio's worker tells the project's providers to send (worker-env.ts), with the real providers of core: only
// values that Studio itself put into the variable are followed or replaced, never one the project's code wrote there.
// Deterministic: injected fetch, made-up keys, no network.
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProviderFromModel } from "@omega/core";
import {
  applyWorkerEnvValues,
  followSessionModelKeys,
  workerSessionEnvironment,
} from "./worker-env.js";

const NAMES = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "GEMINI_API_KEY", "GOOGLE_API_KEY"];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  for (const name of NAMES) delete process.env[name];
});
afterEach(() => {
  delete (globalThis as unknown as Record<symbol, unknown>)[
    Symbol.for("omega.studio.sessionModelKeys")
  ];
  for (const name of NAMES)
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
});

/** The worker writes a key given in the page, or with null one that was forgotten. */
const page = (name: string, value: string | null) =>
  applyWorkerEnvValues({ [name]: value }, process.env, true);

/** A provider made now from the environment; each call answers the key it sent (undefined: nothing was sent). */
function made(spec = "openai:gpt-4o-mini") {
  let sent: string | undefined;
  const provider = createProviderFromModel(spec, {
    retry: false,
    fetch: (async (_input, init) => {
      sent = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "(no key)";
      return new Response("{}", { status: 401 });
    }) as typeof fetch,
  });
  return async () => {
    sent = undefined;
    await provider
      .generate({
        agent: { name: "a", instructions: "", model: spec },
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      } as never)
      .catch(() => undefined);
    return sent;
  };
}

it("never replaces or sends a key that the project's code wrote into the variable", async () => {
  process.env.OPENAI_API_KEY = "start-key";
  followSessionModelKeys();
  const shared = made();
  process.env.OPENAI_API_KEY = "customer-key-b";
  const b = made();
  page("OPENAI_API_KEY", "page-key");
  expect([await shared(), await b()]).toEqual(["page-key", "customer-key-b"]);
  process.env.OPENAI_API_KEY = "customer-key-c";
  const c = made();
  expect([await shared(), await b(), await c()]).toEqual([
    "page-key",
    "customer-key-b",
    "customer-key-c",
  ]);
  page("OPENAI_API_KEY", "start-key");
  expect([await shared(), await b(), await c()]).toEqual([
    "start-key",
    "customer-key-b",
    "customer-key-c",
  ]);
});

it("a key given in the page takes the place of one read from the vendor's second variable, and gives it back", async () => {
  process.env.GOOGLE_API_KEY = "start-key";
  followSessionModelKeys();
  const before = made("google:gemini-3.5-flash");
  page("GEMINI_API_KEY", "page-key");
  const during = made("google:gemini-3.5-flash");
  expect([await before(), await during()]).toEqual(["page-key", "page-key"]);
  process.env.GOOGLE_API_KEY = "customer-key-b";
  page("GEMINI_API_KEY", null);
  expect([await before(), await during()]).toEqual(["start-key", "start-key"]);
});

it("a worker that starts with the page's key follows it when the same key is sent to it again", async () => {
  process.env.OPENAI_API_KEY = "page-key-1";
  followSessionModelKeys();
  page("OPENAI_API_KEY", "page-key-1");
  const ask = made();
  page("OPENAI_API_KEY", "page-key-2");
  expect(await ask()).toBe("page-key-2");
  page("OPENAI_API_KEY", null);
  expect(await ask()).toBeUndefined();
  expect(process.env.OPENAI_API_KEY).toBeUndefined();
  expect(workerSessionEnvironment().OPENAI_API_KEY).toBeNull();
});
