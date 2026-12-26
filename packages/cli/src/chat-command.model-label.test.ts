import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { profileConnectStore } from "./chat/profiles.js";
import { isOwnProviderInUse, setOwnProviderInUse } from "./connect/own-provider-in-use.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { savedSessionRoute } from "./chat/session-route.js";
import { priceChatTurn } from "./chat/turn-cost.js";

// Observe the route-aware pricing seam called by line chat. Its internal estimator is a lexical call, not an export call.
// Wrap the real implementation so the resolved-model, usage and session-cost assertions still exercise pricing.
vi.mock("./chat/turn-cost.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/turn-cost.js")>();
  return { ...actual, priceChatTurn: vi.fn(actual.priceChatTurn) };
});

/**
 * Lead ruling 266: `omega chat --backend anthropic --model fable` runs claude-fable-5-2, so the line-mode chat names
 * that id where a person reads the model, with the name typed beside it (`claude-fable-5-2 (from fable)`), and prices
 * the turn as that id. At 6b5988032 the welcome, `/model` and `/status` said `fable` and the turn was priced as `fable`.
 *
 * No network: the Connect key is a fixture file under a fresh OMEGA_HOME (built from constants, asserted absent from
 * every output), there is no models.dev cache, and the one model call a turn makes is answered in-process by a
 * scripted fetch that refuses every other URL.
 */
const FIXTURE_KEY = ["fixture", "label", "credential"].join("-");
const ANTHROPIC_MESSAGES = "https://api.anthropic.com/v1/messages";
const homes: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(priceChatTurn).mockClear();
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  homes.push(dir);
  return dir;
}

/** One SSE reply (or one JSON reply) with 1,000 input and 500 output tokens; every other URL is refused and recorded. */
function scriptedAnthropic(): { readonly urls: string[] } {
  const urls: string[] = [];
  const sse = [
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [], model: "fixture", usage: { input_tokens: 1000, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "scripted reply" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 500 } },
    { type: "message_stop" }
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const whole = {
    id: "msg_fixture", type: "message", role: "assistant", model: "fixture", stop_reason: "end_turn",
    content: [{ type: "text", text: "scripted reply" }], usage: { input_tokens: 1000, output_tokens: 500 }
  };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    if (url !== ANTHROPIC_MESSAGES) throw new Error(`scripted fetch refuses ${url}`);
    const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
    return body.stream === true
      ? new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(whole), { status: 200, headers: { "content-type": "application/json" } });
  });
  return { urls };
}

interface ChatSetup {
  readonly keys?: readonly string[];
  readonly saved?: object;
  readonly env?: NodeJS.ProcessEnv;
  /** Signed in to ChatGPT (`omega login openai-chatgpt`). */
  readonly chatGpt?: true;
  /** Signed in to a gateway at this address (`omega login`). */
  readonly gateway?: string;
  /** The address of a provider of your own, `lite` (`~/.omega/providers.json`), that names its models as `openai/<id>`. */
  readonly own?: string;
  /** Its id, when it is not `lite`. */
  readonly ownId?: string;
  /** A folder with programs of its own, in front of PATH. */
  readonly bin?: string;
  /** Where the chat keeps its session, to read afterwards. */
  readonly sessions?: InMemoryDurableRunStore;
}

async function chat(args: readonly string[], lines: readonly string[], setup: ChatSetup = {}): Promise<{ readonly code: number; readonly text: string; readonly errors: string }> {
  const home = freshDir("omega-model-label-home-");
  for (const file of ["anthropic.key", ...(setup.keys ?? [])]) writeFileSync(path.join(home, file), FIXTURE_KEY, "utf8");
  const workspace = freshDir("omega-model-label-ws-");
  if (setup.saved !== undefined) {
    mkdirSync(path.join(workspace, ".omega"));
    writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify(setup.saved), "utf8");
  }
  if (setup.gateway !== undefined) {
    const user = { id: "u", email: "a@example.com", name: "A" }, org = { id: "o", name: "Org", plan: "team" };
    writeFileSync(path.join(home, "auth.json"), JSON.stringify({ version: 1, gatewayUrl: setup.gateway, authMode: "device", accessToken: FIXTURE_KEY, user, org, savedAt: "2026-01-01T00:00:00.000Z" }), { mode: 0o600 });
  }
  if (setup.own !== undefined) {
    const lite = { id: setup.ownId ?? "lite", kind: "openai-compatible", baseUrl: setup.own, apiKeyEnv: "LITE_KEY", defaultModel: "openai/gpt-4o-mini" };
    writeFileSync(path.join(home, "providers.json"), JSON.stringify({ providers: [lite] }), "utf8");
  }
  const env = { ...setup.env, OMEGA_HOME: home, HOME: home, PATH: [...(setup.bin !== undefined ? [setup.bin] : []), process.env.PATH ?? ""].join(path.delimiter), OMEGA_MODELS_DEV_REFRESH: "0", OMEGA_NO_UPDATE_CHECK: "1" } as NodeJS.ProcessEnv;
  if (setup.chatGpt === true) {
    await profileConnectStore(env).setCredential({
      vendor: "openai-chatgpt", authMode: "oauth", secret: new RedactedSecret("account-fixture", "test"), refreshToken: new RedactedSecret("refresh-fixture", "test"),
      expiresAt: Date.now() + 86_400_000, source: "login", meta: { chatgptAccountId: "acct_fixture" }
    });
  }
  const chunks: string[] = [], errors: string[] = [];
  const code = await chatCommand([...args], {
    isTty: false,
    workspace,
    env,
    memory: new InMemoryMemoryStore(),
    sessionStore: setup.sessions ?? new InMemoryDurableRunStore(),
    sleep: async () => {},
    stdout: { write: (chunk: string) => (chunks.push(String(chunk)), true) } as never,
    stderr: { write: (chunk: string) => (errors.push(String(chunk)), true) } as never,
    stdin: (async function* () { for (const line of lines) yield `${line}\n`; })() as never
  });
  const text = chunks.join("");
  expect(text).not.toContain(FIXTURE_KEY);
  return { code, text, errors: errors.join("") };
}

/** The one JSON record of `key` in the output (`{"model":…}` for `/model --json`, `{"status":…}` for `/status --json`). */
function jsonRecord(text: string, key: string): Record<string, unknown> {
  for (const line of text.split("\n")) {
    if (!line.startsWith(`{"${key}":`)) continue;
    return (JSON.parse(line) as Record<string, Record<string, unknown>>)[key]!;
  }
  throw new Error(`no {"${key}": …} record in:\n${text.slice(-2000)}`);
}

describe("line mode names the resolved model, with the name typed beside it", () => {
  it("--model fable: the welcome, /model and /status show claude-fable-5-2 (from fable); --json carries model and requestedModel", async () => {
    const { code, text } = await chat(
      ["--backend", "anthropic", "--model", "fable"],
      ["/model", "/model --json", "/status", "/status --json", "/exit"]
    );
    expect(code).toBe(0);
    // The welcome's model chip is compact (it drops `claude-`, as it does for every Claude id), then the name typed.
    expect(text).toContain("▌ omega    fable-5-2 (from fable)\n");
    expect(text).not.toContain("sandbox on");
    expect(text).toContain("current   : claude-fable-5-2 (from fable)");
    expect(text).toContain("model: claude-fable-5-2 (from fable)");
    const model = jsonRecord(text, "model");
    expect(model.current).toMatchObject({ model: "claude-fable-5-2", requestedModel: "fable" });
    const status = jsonRecord(text, "status");
    expect(status).toMatchObject({ model: "claude-fable-5-2", requestedModel: "fable" });
    expect(text).not.toMatch(/current {3}: fable\b/u);
  }, 60_000);

  it("control: a full id typed as itself shows the id with no suffix, and --json has no requestedModel", async () => {
    const { code, text } = await chat(
      ["--backend", "anthropic", "--model", "claude-fable-5-2"],
      ["/model", "/model --json", "/status --json", "/exit"]
    );
    expect(code).toBe(0);
    expect(text).toContain("▌ omega    fable-5-2\n");
    expect(text).not.toContain("sandbox on");
    expect(text).toContain("current   : claude-fable-5-2\n");
    expect(text).not.toContain("(from ");
    expect(jsonRecord(text, "model").current).not.toHaveProperty("requestedModel");
    expect(jsonRecord(text, "status")).not.toHaveProperty("requestedModel");
  }, 60_000);

  it("/model fable then shows the same label; a later /model <full id> drops the suffix", async () => {
    const { code, text } = await chat(
      ["--backend", "anthropic", "--model", "opus"],
      ["/model fable", "/model", "/model claude-opus-4-8", "/model", "/exit"]
    );
    expect(code).toBe(0);
    const blocks = text.split("\n  model:\n").slice(1);
    expect(blocks).toHaveLength(4);
    expect(blocks[0]).toContain("switched  : claude-fable-5-2 / anthropic");
    expect(blocks[1]).toContain("current   : claude-fable-5-2 (from fable)");
    expect(blocks[3]).toContain("current   : claude-opus-4-8\n");
    expect(blocks[3]).not.toContain("(from ");
  }, 60_000);

  it("the turn is priced as the resolved id: --model opus is priced as claude-opus-5-6, --model fable as claude-fable-5-2", async () => {
    const opus = scriptedAnthropic();
    const priced = await chat(["--backend", "anthropic", "--model", "opus"], ["hello", "/cost --json", "/exit"]);
    expect(priced.code).toBe(0);
    expect(opus.urls.length).toBeGreaterThan(0);
    expect(new Set(opus.urls)).toEqual(new Set([ANTHROPIC_MESSAGES]));
    const pricedAs = vi.mocked(priceChatTurn).mock.calls.map(([input]) => input.model);
    expect(pricedAs).toContain("claude-opus-5-6");
    expect(pricedAs).not.toContain("opus");
    // claude-opus-5-6 has a price; the typed `opus` had none, so at 6b5988032 the session cost was unpriced.
    expect(jsonRecord(priced.text, "cost")).toMatchObject({ inputTokens: 1000, outputTokens: 500, priced: true });
    expect(priced.text).toContain("model=claude-opus-5-6");
    expect(jsonRecord(priced.text, "cost").usd).toBeGreaterThan(0);
    expect(vi.mocked(priceChatTurn).mock.calls.some(([input]) =>
      input.model === "claude-opus-5-6" && input.usage?.inputTokens === 1000 && input.usage.outputTokens === 500
    )).toBe(true);

    vi.mocked(priceChatTurn).mockClear();
    scriptedAnthropic();
    const fable = await chat(["--backend", "anthropic", "--model", "fable"], ["hello", "/exit"]);
    expect(fable.code).toBe(0);
    const fablePricedAs = vi.mocked(priceChatTurn).mock.calls.map(([input]) => input.model);
    expect(fablePricedAs).toContain("claude-fable-5-2");
    expect(fablePricedAs).not.toContain("fable");
    expect(fable.text).toContain("model=claude-fable-5-2");
  }, 60_000);

  it("--model anthropic/<id> goes to Anthropic in a project whose saved provider is OpenAI", async () => {
    const { urls } = scriptedAnthropic();
    const { code } = await chat(["--model", "anthropic/claude-opus-5-5"], ["hello", "/exit"], { keys: ["openai.key"], saved: { backend: "openai", model: "gpt-5.5" } });
    expect(code).toBe(0);
    expect(new Set(urls)).toEqual(new Set([ANTHROPIC_MESSAGES]));
  }, 60_000);

  it.each([
    ["gpt-4o", ["hello", "/exit"], "https://api.openai.com", "OpenAI answers and is paid with the key in OPENAI_API_KEY, not your saved provider Groq. To stay on Groq, start without --model or name one of its models."],
    ["anthropic/claude-opus-5-5", [], "https://api.anthropic.com", "Anthropic answers and is paid with your saved key, not your saved provider Groq. To stay on Groq, start without --model or name one of its models."],
    ["openai/gpt-oss-120b", ["hello", "/exit"], "https://api.groq.com", undefined],
    [undefined, [], "https://api.groq.com", undefined]
  ])("--model %s over a saved Groq says on stderr whose key pays when another provider answers", async (model, lines, origin, line) => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      asked.push(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).origin);
      return new Response(JSON.stringify({ error: { message: "scripted refusal" } }), { status: 400 });
    });
    const args = [...(lines.length === 0 ? ["-p", "hello"] : []), ...(model !== undefined ? ["--model", model] : [])];
    const { text, errors } = await chat(args, lines, { keys: ["groq.key"], saved: { backend: "groq", model: "openai/gpt-oss-20b" }, env: { OPENAI_API_KEY: "openai-fixture" } });
    expect(new Set(asked)).toEqual(new Set([origin]));
    expect(text).not.toContain("is paid with");
    expect(errors.split("\n").filter((each) => each.includes("is paid with"))).toEqual(line === undefined ? [] : [`omega: ${line}`]);
  }, 60_000);

  it.each(["openai", "codex", "gpt"])("a proxy in OPENAI_BASE_URL keeps answering for a paid provider's name when the project saved %s", async (backend) => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      asked.push(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).origin);
      return new Response(JSON.stringify({ error: { message: "scripted refusal" } }), { status: 400 });
    });
    await chat(["--model", "mistral"], ["hello", "/exit"], {
      keys: ["openai.key", "mistral.key"],
      saved: { backend, model: "gpt-4o" },
      env: { OPENAI_BASE_URL: "http://127.0.0.1:4000/v1", OPENAI_API_KEY: "fixture", MISTRAL_API_KEY: "fixture" },
    });
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(asked)).toEqual(new Set(["http://127.0.0.1:4000"]));
  }, 60_000);

  /** Refuses every message and keeps where each one went. */
  function refusedCalls(keys: string[] = []): Array<{ readonly origin: string; readonly model: unknown }> {
    const calls: Array<{ readonly origin: string; readonly model: unknown }> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      keys.push(headers.get("authorization") ?? headers.get("x-api-key") ?? headers.get("x-goog-api-key") ?? "");
      if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "groq/llama-3.3-70b" }] })); // the one-key gateway's list
      calls.push({ origin: new URL(url).origin, model: (JSON.parse(String(init?.body ?? "{}")) as { model?: unknown }).model });
      return new Response(JSON.stringify({ error: { message: "scripted refusal" } }), { status: 400 });
    });
    return calls;
  }

  it("/model openai/gpt-4o moves the chat to OpenAI, and the next message goes there", async () => {
    const calls = refusedCalls();
    const { code, text } = await chat(["--backend", "anthropic", "--model", "opus"], ["/model openai/gpt-4o", "hello", "/status --json", "/exit"], { keys: ["openai.key"] });
    expect(code).toBe(1); // the stub refuses "hello", the one message of this chat
    expect(text).toContain("switched  : gpt-4o / openai");
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toEqual({ origin: "https://api.openai.com", model: "gpt-4o" });
    expect(jsonRecord(text, "status")).toMatchObject({ model: "gpt-4o" });
  }, 60_000);

  it("a chat that /model moved to another provider saves the pair that answered", async () => {
    const { urls } = scriptedAnthropic();
    const sessions = new InMemoryDurableRunStore();
    const { code } = await chat([], ["/model anthropic/claude-opus-5-5", "hello", "/exit"], { keys: ["groq.key"], saved: { backend: "groq", model: "openai/gpt-oss-20b" }, sessions });
    expect(code).toBe(0);
    expect(new Set(urls)).toEqual(new Set([ANTHROPIC_MESSAGES]));
    expect((await sessions.list()).map(savedSessionRoute)).toEqual([{ provider: "anthropic", model: "claude-opus-5-5" }]);
  }, 60_000);

  it("a chat that /model moved to the person's own provider `claude` means that one by the name until it leaves it", async () => {
    const calls = refusedCalls(), own = "http://127.0.0.1:4300";
    const setup = { keys: ["groq.key"], saved: { backend: "groq", model: "openai/gpt-oss-20b" }, own: `${own}/v1`, ownId: "claude", env: { LITE_KEY: "fixture" } };
    try {
      await chat([], ["/model claude/openai/gpt-4o-mini", "hello", "/exit"], setup);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) expect(call).toEqual({ origin: own, model: "openai/gpt-4o-mini" });
      expect(isOwnProviderInUse("claude")).toBe(true); // what /cd and /restart tell the next chat
      await chat([], ["/model claude/openai/gpt-4o-mini", "/model groq", "/exit"], setup);
      expect(isOwnProviderInUse("claude")).toBe(false);
    } finally {
      setOwnProviderInUse(undefined);
    }
  }, 60_000);

  it("/model with a paid provider's name stays on the person's own proxy, also for a provider saved as codex", async () => {
    const calls = refusedCalls();
    await chat([], ["/model mistral", "hello", "/exit"], {
      keys: ["mistral.key"],
      saved: { backend: "codex", model: "gpt-4o" },
      env: { OPENAI_BASE_URL: "http://127.0.0.1:4000/v1", OPENAI_API_KEY: "fixture", MISTRAL_API_KEY: "fixture" },
    });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toEqual({ origin: "http://127.0.0.1:4000", model: "mistral" });
  }, 60_000);

  /** Every paid provider has a key, so only the rule keeps a chat where it is. */
  const PAID = { OPENAI_API_KEY: "paid-fixture", ANTHROPIC_API_KEY: "paid-fixture", MISTRAL_API_KEY: "paid-fixture", GEMINI_API_KEY: "paid-fixture" };
  const GATEWAY = "http://127.0.0.1:4100", ONE_KEY = ["sk", "agentcc", "fixture"].join("-");

  it.each<[string, readonly string[], ChatSetup, string]>([
    ["a gateway sign-in", [], { gateway: GATEWAY }, GATEWAY],
    ["a gateway sign-in next to another gateway in the environment", [], { gateway: GATEWAY, env: { OMEGA_MODEL_BASE_URL: "http://127.0.0.1:4200/v1", OMEGA_MODEL_API_KEY: "other" } }, GATEWAY],
    ["OMEGA_CHAT_LIVE", [], { env: { OMEGA_CHAT_LIVE: "1", OMEGA_MODEL_BASE_URL: `${GATEWAY}/v1`, OMEGA_MODEL_API_KEY: "gateway-fixture" } }, GATEWAY],
    ["--backend gateway", ["--backend", "gateway"], { env: { OMEGA_MODEL_BASE_URL: `${GATEWAY}/v1`, OMEGA_MODEL_API_KEY: "gateway-fixture" } }, GATEWAY],
    ["the one-key gateway", ["--backend", "groq", "--model", "llama-3.3-70b"], { env: { AGENTCC_API_KEY: ONE_KEY, AGENTCC_BASE_URL: `${GATEWAY}/v1` } }, GATEWAY],
    ["the one-key gateway and --model groq/<id>", ["--model", "groq/llama-3.3-70b"], { env: { AGENTCC_API_KEY: `${ONE_KEY}-2`, AGENTCC_BASE_URL: `${GATEWAY}/v1` } }, GATEWAY],
    ["--model openai/<id> on an address of your own", ["--model", "openai/gpt-4o"], { env: { OPENAI_BASE_URL: `${GATEWAY}/v1` } }, GATEWAY],
    ["--model ollama/<id>", ["--model", "ollama/llama3.2"], {}, "http://localhost:11434"],
    ["a provider of your own", [], { own: `${GATEWAY}/v1`, saved: { backend: "lite" }, env: { LITE_KEY: "lite-fixture" } }, GATEWAY],
    ["--model openrouter/<id>", ["--model", "openrouter/openai/gpt-4o"], { env: { OPENROUTER_API_KEY: "router-fixture" } }, "https://openrouter.ai"]
  ])("/model never takes a chat started with %s to a paid provider's key", async (name, args, setup, origin) => {
    const names = ["gpt-4o", "openai/gpt-4o-mini", "claude-opus-5-5", ...(origin.startsWith("https://openrouter") ? ["gpt"] : ["mistral"])];
    const keys: string[] = [], calls = refusedCalls(keys);
    const { text } = await chat(args, ["hello", ...names.flatMap((model) => [`/model ${model}`, "hello"]), "/exit"], { ...setup, env: { ...PAID, ...setup.env } });
    expect(calls.length).toBeGreaterThan(names.length);
    expect(new Set(calls.map((call) => call.origin))).toEqual(new Set([origin]));
    if (!args.includes("openai/gpt-4o")) expect(keys.join()).not.toContain("paid-fixture");
    expect(text.includes("status    : not-switchable")).toBe(/one-key|next to another/u.test(name)); // no `--backend` name binds these again
  }, 60_000);

  it.skipIf(process.platform === "win32")("/model never takes a chat off the person's Claude Code sign-in, nor asks it for another maker's model", async () => {
    const calls = refusedCalls(), bin = freshDir("omega-model-label-bin-"), asked = path.join(bin, "asked");
    // A signed-in `claude`: it keeps the model of each message and answers.
    writeFileSync(path.join(bin, "claude"), `#!${process.execPath}
const args = process.argv.slice(2), say = (record) => console.log(JSON.stringify({ session_id: "s-1", ...record }));
if (args[0] === "--version") console.log("2.1.0 (Claude Code)");
else if (args[0] === "auth") say({ loggedIn: true, authMethod: "claude.ai" });
else {
  require("node:fs").appendFileSync(${JSON.stringify(asked)}, args[args.indexOf("--model") + 1] + "\\n");
  say({ type: "system", subtype: "init" });
  say({ type: "result", subtype: "success", is_error: false, result: "scripted reply" });
}
`, { mode: 0o755 });
    const names = ["google", "google/gemini-3.5-flash", "openai/gpt-4o", "gpt-4o", "claude", "claude-opus-5-5"];
    const { text } = await chat(["--backend", "claude-code", "--model", "claude-opus-5-5"], ["hello", ...names.flatMap((name) => [`/model ${name}`, "hello"]), "/exit"], { bin, env: PAID });
    expect(readFileSync(asked, "utf8").trim().split("\n")).toEqual(Array.from({ length: names.length + 1 }, () => "claude-opus-5-5"));
    expect(calls).toEqual([]);
    expect(text.match(/status {4}: not-switchable/gu)).toHaveLength(names.length);
  }, 60_000);

  it("still leaves a chat started with --model openai/<id> for the provider /model names, and changes the model on it", async () => {
    const calls = refusedCalls();
    await chat(["--model", "openai/gpt-4o"], ["/model gpt-4o-mini", "hello", "/model openai/gpt-4o", "hello", "/model mistral/mistral-large-latest", "hello", "/exit"], { env: PAID });
    expect([...new Set(calls.map((call) => `${call.origin} ${String(call.model)}`))]).toEqual([
      "https://api.openai.com gpt-4o-mini",
      "https://api.openai.com gpt-4o",
      "https://api.mistral.ai mistral-large-latest"
    ]);
  }, 60_000);

  it.each([["codex"], ["gpt"], ["GPT"], ["gpt-5.5"], ["openai/gpt-5.5"]])("--model %s and /model %s keep a project on a ChatGPT sign-in, with an OpenAI key in the environment", async (name) => {
    for (const [args, lines] of [[["--model", name], ["hello"]], [[], [`/model ${name}`, "hello"]]]) {
      const keys: string[] = [], calls = refusedCalls(keys);
      await chat(args!, [...lines!, "/exit"], { chatGpt: true, saved: { backend: "openai-chatgpt", model: "gpt-5.5" }, env: PAID });
      expect(calls.length).toBeGreaterThan(0);
      expect(new Set(keys)).toEqual(new Set(["Bearer account-fixture"]));
      if (name.includes("/")) expect(new Set(calls.map((call) => call.model))).toEqual(new Set(["gpt-5.5"]));
    }
  }, 60_000);

  it.each([["gpt-5.5"], ["openai/gpt-5.5"], ["codex"]])("a chat on a ChatGPT sign-in that went to Google comes back to it with /model %s", async (name) => {
    const keys: string[] = [];
    refusedCalls(keys);
    await chat([], ["hello", "/model google/gemini-3.5-flash", "hello", `/model ${name}`, "hello", "/exit"], { chatGpt: true, saved: { backend: "openai-chatgpt", model: "gpt-5.5" }, env: PAID });
    expect(keys.filter((key, at) => key !== keys[at - 1]).map((key) => key.replace("Bearer ", ""))).toEqual(["account-fixture", "paid-fixture", "account-fixture"]);
  }, 60_000);

  it("a chat that /model openai moved from the ChatGPT sign-in to the key comes back to the key", async () => {
    const keys: string[] = [], calls = refusedCalls(keys);
    await chat([], ["/model openai", "hello", "/model google/gemini-3.5-flash", "hello", "/model gpt-5.5", "hello", "/exit"], { chatGpt: true, saved: { backend: "openai-chatgpt", model: "gpt-5.5" }, env: PAID });
    expect(calls.map((call) => call.origin).filter((origin, at, all) => origin !== all[at - 1])).toEqual(["https://api.openai.com", "https://generativelanguage.googleapis.com", "https://api.openai.com"]);
    expect(keys.join()).not.toContain("account-fixture");
  }, 60_000);

  it.each([["gpt-4o"], ["gpt"]])("a chat on GitHub Copilot that went to Google comes back to it with /model %s, not to the paid OpenAI key", async (name) => {
    const calls = refusedCalls();
    await chat([], ["hello", "/model google", "hello", `/model ${name}`, "hello", "/exit"], { saved: { backend: "github-copilot", model: "gpt-4o" }, env: { ...PAID, GITHUB_TOKEN: "copilot-fixture" } });
    expect(calls.map((call) => call.origin).filter((origin, at, all) => origin !== all[at - 1])).toEqual(["https://api.githubcopilot.com", "https://generativelanguage.googleapis.com", "https://api.githubcopilot.com"]);
    expect(calls.at(-1)?.model).toBe("gpt-4o");
  }, 60_000);

  const ROUTER = "https://openrouter.ai", GROQ = "https://api.groq.com", GOOGLE = "https://generativelanguage.googleapis.com";
  it.each<[readonly string[], string, string, readonly string[]]>([
    [["--model", "openrouter/openai/gpt-4o"], "groq", "openai/gpt-4o", [ROUTER, GROQ, ROUTER]],
    [["--backend", "openrouter", "--model", "openrouter/openai/gpt-4o"], "groq", "openai/gpt-4o", [ROUTER, GROQ, ROUTER]],
    [["--backend", "openrouter", "--model", "openai/gpt-4o"], "groq", "openai/gpt-4o", [ROUTER, GROQ, ROUTER]],
    [["--model", "groq/openai/gpt-oss-120b"], "google", "openai/gpt-oss-120b", [GROQ, GOOGLE, GROQ]]
  ])("a chat started with %j that went to %s comes back with /model %s, not to the paid OpenAI key", async (args, away, back, origins) => {
    const calls = refusedCalls();
    await chat(args, ["hello", `/model ${away}`, "hello", `/model ${back}`, "hello", "/exit"], { env: { ...PAID, OPENROUTER_API_KEY: "router-fixture", GROQ_API_KEY: "groq-fixture" } });
    expect(calls.map((call) => call.origin).filter((origin, at, all) => origin !== all[at - 1])).toEqual(origins);
    expect(calls.at(-1)?.model).toBe(back);
  }, 60_000);

  it("a model that /model auto picked at another provider is not looked for at the one the chat was on", async () => {
    const calls = refusedCalls(), setup: ChatSetup = { saved: { backend: "openai", model: "gpt-5.5" }, env: PAID };
    const lines = ["/model google/gemini-3.5-flash", "/model auto", "hello"];
    await chat([], [...lines, "/exit"], setup);
    const picked = calls.at(-1)!;
    expect(picked.origin).toBe("https://api.openai.com");
    calls.length = 0;
    await chat([], [...lines, "/model mistral", `/model ${String(picked.model)}`, "hello", "/exit"], setup);
    expect(calls.at(-1)).toEqual(picked);
  }, 60_000);

  it("--model gpt-5.5 over another saved provider asks the ChatGPT sign-in, not the key in the environment", async () => {
    const keys: string[] = [];
    refusedCalls(keys);
    await chat(["--model", "gpt-5.5"], ["hello", "/exit"], { chatGpt: true, saved: { backend: "anthropic", model: "claude-opus-5-5" }, env: PAID });
    expect(new Set(keys)).toEqual(new Set(["Bearer account-fixture"]));
  }, 60_000);

  it("--effort high reaches a model that takes it, and no model that takes none, here or at another provider, and nothing is sent after /effort auto", async () => {
    const efforts: unknown[] = [];
    vi.stubGlobal("fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string; output_config?: { effort?: string }; reasoning_effort?: string; reasoning?: { effort?: string } };
      efforts.push([body.model, body.output_config?.effort ?? body.reasoning_effort ?? body.reasoning?.effort]);
      return new Response(JSON.stringify({ error: { message: "scripted refusal" } }), { status: 400 });
    });
    await chat(["--backend", "anthropic", "--model", "claude-opus-5-5", "--effort", "high"], ["hello", "/model claude-haiku-4-5", "again", "/model openai/gpt-4o", "and again", "/exit"], { keys: ["openai.key"] });
    expect(new Set(efforts.map((call) => JSON.stringify(call)))).toEqual(new Set([
      JSON.stringify(["claude-opus-5-5", "high"]),
      JSON.stringify(["claude-haiku-4-5", undefined]),
      JSON.stringify(["gpt-4o", undefined])
    ]));
    efforts.length = 0;
    await chat(["--backend", "xai", "--model", "grok-4", "--effort", "high"], ["hello", "/effort auto", "again", "/exit"], { env: { XAI_API_KEY: "fixture" } });
    expect(efforts.at(0)).toEqual(["grok-4", "high"]);
    expect(efforts.at(-1)).toEqual(["grok-4", undefined]);
  }, 60_000);
});
