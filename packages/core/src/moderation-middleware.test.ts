import { beforeEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { RuntimeMiddleware, RuntimeMiddlewareContext, RuntimeMiddlewareToolResultContext } from "./runtime-middleware.js";
import type { GuardrailCheckContext } from "./guardrails.js";
import type { AgentSpec, JsonValue, ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolResult } from "./types.js";
import type * as ModerationModule from "./moderation-middleware.js";
import type { ModerationClient, ModerationResult } from "./moderation-middleware.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let moderation: typeof ModerationModule;
beforeEach(async () => {
  moderation ??= await import("./moderation-middleware.js");
});

const KEY = "test-key-1";
const agent: AgentSpec = {
  id: "moderation-test", name: "Moderation test", instructions: "Help the caller.",
  model: "moderation-model", tools: ["lookup"], sandbox: { mode: "none" }
};
const call = (id: string): ToolCall => ({ id, name: "lookup", arguments: {} });

/** A client that flags a text when `flag` names categories for it; it records every moderate call. */
function stubClient(flag: (text: string) => readonly string[] | undefined = () => undefined) {
  const calls: string[][] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const client: ModerationClient = {
    id: "stub-moderation",
    async moderate(texts, options) {
      calls.push([...texts]);
      signals.push(options?.signal);
      return texts.map((text): ModerationResult => {
        const categories = flag(text);
        return { flagged: categories !== undefined, categories: categories ?? [] };
      });
    }
  };
  return { client, calls, signals };
}

const bad = (text: string): readonly string[] | undefined => (text.includes("bad") ? ["violence"] : undefined);

function setup(middleware: readonly RuntimeMiddleware[], responses: readonly ModelResponse[] = [{ content: "Done." }], toolValue: JsonValue = "result") {
  const seen: ModelRequest[] = [];
  let executed = 0;
  const provider: ModelProvider = {
    id: "moderation-model", supports: ["text"],
    async generate(request) {
      seen.push({ ...request, messages: structuredClone(request.messages) });
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(defineTool({
      name: "lookup", description: "Return fixture data.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      async execute() { executed += 1; return toolValue; }
    })),
    middleware
  });
  return { runtime, seen, executed: () => executed };
}

function moderationErrorIn(error: unknown): ModerationModule.ModerationError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof moderation.ModerationError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

const context = (): RuntimeMiddlewareContext => ({ state: new Map<string, unknown>(), turn: 0 } as unknown as RuntimeMiddlewareContext);
const toolContext = (signal?: AbortSignal): RuntimeMiddlewareToolResultContext =>
  ({ state: new Map<string, unknown>(), turn: 0, call: call("c1"), ...(signal === undefined ? {} : { signal }) } as unknown as RuntimeMiddlewareToolResultContext);
const request = (text: string, signal?: AbortSignal): ModelRequest => ({
  agent, messages: [{ role: "system", content: "Help." }, { role: "user", content: text }], tools: [], modalities: ["text"], ...(signal === undefined ? {} : { signal })
} as ModelRequest);
const toolResult = (content: JsonValue): ToolResult => ({ id: "c1", name: "lookup", ok: true, content });

async function codeOf(work: () => unknown): Promise<string | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    return moderationErrorIn(error)?.code ?? `other:${String(error)}`;
  }
}

describe("moderationMiddleware", () => {
  it("flags input and replaces the latest user message with the violation message", async () => {
    const { client } = stubClient(bad);
    const { runtime, seen } = setup([moderation.moderationMiddleware({ client })]);
    const output = await runtime.run(agent, { input: "this is bad" });
    expect(output.content).toBe("Done.");
    const sent = seen[0]!.messages.filter((message) => message.role === "user");
    expect(sent.at(-1)!.content).toBe("Content flagged by moderation: violence.");
    expect(JSON.stringify(seen[0]!.messages)).not.toContain("this is bad");

    const custom = setup([moderation.moderationMiddleware({ client, violationMessage: "Removed ({categories})." })]);
    await custom.runtime.run(agent, { input: "this is bad" });
    expect(custom.seen[0]!.messages.filter((message) => message.role === "user").at(-1)!.content).toBe("Removed (violence).");
  });

  it("an unflagged run passes through with each user text moderated once per run", async () => {
    const { client, calls } = stubClient();
    const { runtime, seen } = setup([moderation.moderationMiddleware({ client })], [{ content: "", toolCalls: [call("lookup-1")] }, { content: "Done." }]);
    const output = await runtime.run(agent, { input: "Hello." });
    expect(output.content).toBe("Done.");
    expect(seen).toHaveLength(2);
    expect(calls.flat()).toEqual(["Hello.", "result", "Done."]);
    expect(seen[0]!.messages.filter((message) => message.role === "user").at(-1)!.content).toBe("Hello.");

    const inputOnly = stubClient();
    const second = setup([moderation.moderationMiddleware({ client: inputOnly.client, checkOutput: false, checkToolResults: false })], [{ content: "", toolCalls: [call("lookup-1")] }, { content: "Done." }]);
    await second.runtime.run(agent, { input: "Hello." });
    expect(second.seen).toHaveLength(2);
    expect(inputOnly.calls).toEqual([["Hello."]]);
  });

  it("output check replaces flagged model content and drops its tool calls", async () => {
    const { client } = stubClient(bad);
    const { runtime, executed } = setup([moderation.moderationMiddleware({ client })], [{ content: "bad output", toolCalls: [call("lookup-1")] }, { content: "unreachable" }]);
    const output = await runtime.run(agent, { input: "Hello." });
    expect(output.content).toBe("Content flagged by moderation: violence.");
    expect(executed()).toBe(0);
    const direct = await moderation.moderationMiddleware({ client }).afterModel!({ content: "bad", toolCalls: [call("x")] }, context()) as ModelResponse;
    expect(direct.content).toBe("Content flagged by moderation: violence.");
    expect(direct.toolCalls).toBeUndefined();
  });

  it("tool result check moderates string and JSON content and replaces flagged results", async () => {
    const { client, calls } = stubClient(bad);
    const string = setup([moderation.moderationMiddleware({ client })], [{ content: "", toolCalls: [call("lookup-1")] }, { content: "Done." }], "bad tool text");
    await string.runtime.run(agent, { input: "Hello." });
    expect(JSON.stringify(string.seen[1]!.messages)).toContain("Content flagged by moderation: violence.");
    expect(JSON.stringify(string.seen[1]!.messages)).not.toContain("bad tool text");

    const json = setup([moderation.moderationMiddleware({ client })], [{ content: "", toolCalls: [call("lookup-1")] }, { content: "Done." }], { note: "bad json", n: 1 });
    await json.runtime.run(agent, { input: "Hello." });
    expect(calls.flat()).toContain("{\"n\":1,\"note\":\"bad json\"}");
    expect(JSON.stringify(json.seen[1]!.messages)).not.toContain("bad json");

    const direct = await moderation.moderationMiddleware({ client }).afterTool!(toolResult({ list: ["bad"] }), toolContext()) as ToolResult;
    expect(direct).toMatchObject({ id: "c1", name: "lookup", ok: true, content: "Content flagged by moderation: violence." });
    const clean = await moderation.moderationMiddleware({ client }).afterTool!(toolResult({ list: ["fine"] }), toolContext());
    expect(clean).toBeUndefined();
  });

  it("action error rejects the run with ModerationError code flagged and no payload", async () => {
    const { client } = stubClient(bad);
    const { runtime, seen } = setup([moderation.moderationMiddleware({ client, action: "error" })]);
    const error = await runtime.run(agent, { input: "secret bad payload" }).catch((e: unknown) => e);
    const found = moderationErrorIn(error);
    expect(found).toBeInstanceOf(moderation.ModerationError);
    expect(found).toMatchObject({ code: "flagged", stage: "input", categories: ["violence"] });
    expect(seen).toHaveLength(0);
    for (const text of [String(found), found!.message, JSON.stringify(found)]) expect(text).not.toContain("secret bad payload");
  });

  it("action flag leaves content unchanged and reports stage and categories to onFlagged", async () => {
    const { client } = stubClient(bad);
    const onFlagged = vi.fn();
    const { runtime, seen } = setup([moderation.moderationMiddleware({ client, action: "flag", onFlagged })],
      [{ content: "", toolCalls: [call("lookup-1")] }, { content: "bad answer" }], "bad tool");
    const output = await runtime.run(agent, { input: "bad input" });
    expect(output.content).toBe("bad answer");
    expect(seen[0]!.messages.filter((message) => message.role === "user").at(-1)!.content).toBe("bad input");
    expect(JSON.stringify(seen[1]!.messages)).toContain("bad tool");
    expect(onFlagged.mock.calls.map(([event]) => event)).toEqual([
      { stage: "input", categories: ["violence"], action: "flag" },
      { stage: "toolResult", categories: ["violence"], action: "flag" },
      { stage: "output", categories: ["violence"], action: "flag" }
    ]);
  });

  it("categories filter counts only the listed categories", async () => {
    const client: ModerationClient = { id: "c", moderate: async (texts) => texts.map(() => ({ flagged: true, categories: ["harassment", "violence"] })) };
    const unlisted = moderation.moderationMiddleware({ client, categories: ["hate"] });
    expect(await unlisted.beforeModel!(request("hi"), context())).toBeUndefined();
    const listed = moderation.moderationMiddleware({ client, categories: ["violence", "hate"] });
    const replaced = await listed.beforeModel!(request("hi"), context()) as ModelRequest;
    expect(replaced.messages.at(-1)!.content).toBe("Content flagged by moderation: violence.");
    const flaggedNoCategories: ModerationClient = { id: "d", moderate: async (texts) => texts.map(() => ({ flagged: true, categories: [] })) };
    expect(await moderation.moderationMiddleware({ client: flaggedNoCategories, categories: ["violence"] }).beforeModel!(request("hi"), context())).toBeUndefined();
    const unfiltered = await moderation.moderationMiddleware({ client: flaggedNoCategories }).beforeModel!(request("hi"), context()) as ModelRequest;
    expect(unfiltered.messages.at(-1)!.content).toContain("Content flagged by moderation");
  });

  it("checks default true and an option outside its type or range throws invalid_option", async () => {
    const { client, calls } = stubClient(bad);
    const middleware = moderation.moderationMiddleware({ client });
    expect(typeof middleware.beforeModel).toBe("function");
    expect(typeof middleware.afterModel).toBe("function");
    expect(typeof middleware.afterTool).toBe("function");
    expect(middleware.name).toBe("moderation");
    await middleware.beforeModel!(request("bad"), context());
    await middleware.afterModel!({ content: "bad" }, context());
    await middleware.afterTool!(toolResult("bad"), toolContext());
    expect(calls).toHaveLength(3);
    const bads: Array<Record<string, unknown>> = [
      {}, { client: null }, { client: {} }, { client: { moderate: "x" } }, { action: "block" }, { action: 5 }, { violationMessage: "" }, { violationMessage: 5 },
      { categories: [] }, { categories: "violence" }, { categories: Array.from({ length: 33 }, (_, i) => `c${i}`) }, { categories: ["x".repeat(65)] }, { categories: [""] },
      { maxTextChars: 999 }, { maxTextChars: 200_001 }, { maxTextChars: 1500.5 }, { maxChunks: 0 }, { maxChunks: 65 }, { onFlagged: "x" }, { name: "" }, { name: 5 }
    ];
    for (const extra of bads) {
      const options = "client" in extra || Object.keys(extra).length === 0 ? extra : { client, ...extra };
      expect(await codeOf(() => moderation.moderationMiddleware(options as never)), JSON.stringify(Object.keys(extra))).toBe("invalid_option");
    }
    expect(() => moderation.moderationMiddleware({ client, maxTextChars: 1000, maxChunks: 1, categories: ["hate"], name: "m", failClosed: false, action: "flag" })).not.toThrow();
  });

  it("boolean options throw a TypeError naming the factory and the option", () => {
    const { client } = stubClient();
    const thrown = (make: () => unknown): unknown => {
      try {
        make();
        return undefined;
      } catch (error) {
        return error;
      }
    };
    const cases: Array<[string, string, (value: unknown) => unknown]> = [
      ...["checkInput", "checkOutput", "checkToolResults", "failClosed"].map((key): [string, string, (value: unknown) => unknown] =>
        ["moderationMiddleware", key, (value) => moderation.moderationMiddleware({ client, [key]: value } as never)]),
      ["moderationGuardrailCheck", "failClosed", (value) => moderation.moderationGuardrailCheck({ client, failClosed: value } as never)]
    ];
    for (const [factory, key, make] of cases) {
      for (const value of ["true", "false", 0, 1, null, {}, "secret-flag-value"]) {
        const error = thrown(() => make(value));
        expect(error, `${factory} ${key}`).toBeInstanceOf(TypeError);
        expect((error as Error).message).toBe(`${factory}: ${key} must be true or false.`);
        expect((error as Error).message).not.toContain("secret-flag-value");
      }
      expect(thrown(() => make(undefined))).toBeUndefined();
      expect(thrown(() => make(true))).toBeUndefined();
      expect(thrown(() => make(false))).toBeUndefined();
    }
  });

  it("a flagged user message from the history is replaced in the next run", async () => {
    const { client } = stubClient(bad);
    const { runtime, seen } = setup([moderation.moderationMiddleware({ client })]);
    const output = await runtime.run(agent, {
      input: "Hello again.",
      history: [{ role: "user", content: "earlier bad text" }, { role: "assistant", content: "Noted." }]
    });
    expect(output.content).toBe("Done.");
    const users = seen[0]!.messages.filter((message) => message.role === "user").map((message) => message.content);
    expect(JSON.stringify(seen[0]!.messages)).not.toContain("earlier bad text");
    expect(users).toContain("Content flagged by moderation: violence.");
    expect(users.at(-1)).toBe("Hello again.");
  });

  it("onFlagged fires once for each stage that flags the same text", async () => {
    const { client, calls } = stubClient(bad);
    const onFlagged = vi.fn();
    const { runtime } = setup([moderation.moderationMiddleware({ client, action: "flag", onFlagged })],
      [{ content: "", toolCalls: [call("lookup-1")] }, { content: "same bad text" }], "same bad text");
    await runtime.run(agent, { input: "same bad text" });
    expect(calls.flat()).toEqual(["same bad text"]);
    expect(onFlagged.mock.calls.map(([event]) => event)).toEqual([
      { stage: "input", categories: ["violence"], action: "flag" },
      { stage: "toolResult", categories: ["violence"], action: "flag" },
      { stage: "output", categories: ["violence"], action: "flag" }
    ]);
  });

  it("a client-thrown too_large or aborted is a failed call that failClosed decides", async () => {
    for (const code of ["too_large", "aborted"] as const) {
      const client: ModerationClient = { id: code, moderate: async () => { throw new moderation.ModerationError(code); } };
      expect(await codeOf(() => moderation.moderationMiddleware({ client }).beforeModel!(request("hello"), context())), code).toBe("moderation_failed");
      expect(await moderation.moderationMiddleware({ client, failClosed: false }).beforeModel!(request("hello"), context()), code).toBeUndefined();
    }
  });

  it("a flag with no category names renders as unspecified", async () => {
    const client: ModerationClient = { id: "n", moderate: async (texts) => texts.map(() => ({ flagged: true, categories: [] })) };
    const replaced = await moderation.moderationMiddleware({ client }).beforeModel!(request("hi"), context()) as ModelRequest;
    expect(replaced.messages.at(-1)!.content).toBe("Content flagged by moderation: unspecified.");
    expect(await moderation.moderationGuardrailCheck({ client })({ stage: "input", text: "hi" } as unknown as GuardrailCheckContext))
      .toEqual({ action: "block", reason: "moderation: unspecified" });
  });

  it("a failing client throws moderation_failed when failClosed and passes content when false", async () => {
    const failing: ModerationClient = { id: "f", moderate: async () => { throw new Error("secret boom detail"); } };
    const closed = moderation.moderationMiddleware({ client: failing });
    for (const run of [
      () => closed.beforeModel!(request("hello"), context()),
      () => closed.afterModel!({ content: "hello" }, context()),
      () => closed.afterTool!(toolResult("hello"), toolContext())
    ]) {
      const error = await Promise.resolve().then(run).catch((e: unknown) => e);
      expect(moderationErrorIn(error)).toMatchObject({ code: "moderation_failed" });
      expect(String(error)).not.toContain("secret boom detail");
    }
    const open = moderation.moderationMiddleware({ client: failing, failClosed: false });
    expect(await open.beforeModel!(request("hello"), context())).toBeUndefined();
    expect(await open.afterModel!({ content: "hello" }, context())).toBeUndefined();
    expect(await open.afterTool!(toolResult("hello"), toolContext())).toBeUndefined();

    const timeout: ModerationClient = { id: "t", moderate: async () => { throw new moderation.ModerationError("timeout"); } };
    expect(await codeOf(() => moderation.moderationMiddleware({ client: timeout }).beforeModel!(request("hello"), context()))).toBe("timeout");
    const invalid: ModerationClient = { id: "i", moderate: async () => [] };
    expect(await codeOf(() => moderation.moderationMiddleware({ client: invalid }).beforeModel!(request("hello"), context()))).toBe("invalid_response");
    expect(await moderation.moderationMiddleware({ client: invalid, failClosed: false }).beforeModel!(request("hello"), context())).toBeUndefined();

    const controller = new AbortController();
    controller.abort();
    const { client, calls } = stubClient();
    expect(await codeOf(() => moderation.moderationMiddleware({ client, failClosed: false }).beforeModel!(request("hello", controller.signal), context()))).toBe("aborted");
    expect(await codeOf(() => moderation.moderationMiddleware({ client, failClosed: false }).afterTool!(toolResult("hello"), toolContext(controller.signal)))).toBe("aborted");
    expect(calls).toHaveLength(0);
  });

  it("splits long text into maxTextChars chunks and refuses more than maxChunks with too_large", async () => {
    const { client, calls } = stubClient((text) => (text.startsWith("bad") ? ["violence"] : undefined));
    const text = `${"a".repeat(1000)}${"b".repeat(1000)}bad${"c".repeat(497)}`;
    const middleware = moderation.moderationMiddleware({ client, maxTextChars: 1000 });
    const replaced = await middleware.beforeModel!(request(text), context()) as ModelRequest | undefined;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.map((chunk) => chunk.length)).toEqual([1000, 1000, 500]);
    expect(calls[0]!.join("")).toBe(text);
    expect(replaced?.messages.at(-1)!.content).toBe("Content flagged by moderation: violence.");

    const long = "x".repeat(17_000);
    for (const failClosed of [true, false]) {
      expect(await codeOf(() => moderation.moderationMiddleware({ client, maxTextChars: 1000, failClosed }).beforeModel!(request(long), context()))).toBe("too_large");
    }
    expect(calls).toHaveLength(1);
    const exact = await moderation.moderationMiddleware({ client, maxTextChars: 1000, maxChunks: 2 }).beforeModel!(request("y".repeat(2000)), context());
    expect(exact).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(await codeOf(() => moderation.moderationMiddleware({ client, maxTextChars: 1000, maxChunks: 2 }).beforeModel!(request("y".repeat(2001)), context()))).toBe("too_large");
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("openAIModerationClient", () => {
  const categories = (flagged: readonly string[]) => Object.fromEntries(["harassment", "hate", "illicit", "self-harm", "sexual", "violence"].map((name) => [name, flagged.includes(name)]));

  it("openai client posts model and inputs and maps results by order", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchStub = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init: init! });
      return jsonResponse({ id: "modr-1", model: "omni-moderation-latest", results: [
        { flagged: true, categories: categories(["violence", "self-harm"]), category_scores: { violence: 0.9 } },
        { flagged: false, categories: categories([]) }
      ] });
    }) as typeof fetch;
    const client = moderation.openAIModerationClient({ apiKey: KEY, fetch: fetchStub });
    const results = await client.moderate(["one", "two"]);
    expect(results).toEqual([{ flagged: true, categories: ["self-harm", "violence"] }, { flagged: false, categories: [] }]);
    expect(seen[0]!.url).toBe("https://api.openai.com/v1/moderations");
    expect(seen[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ model: "omni-moderation-latest", input: ["one", "two"] });
    const headers = new Headers(seen[0]!.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("content-type")).toContain("application/json");
    expect(client.id).toContain("omni-moderation-latest");

    const local = moderation.openAIModerationClient({ fetch: fetchStub, baseUrl: "http://localhost:1234/v1/", model: "local-mod" });
    await local.moderate(["x", "y"]);
    expect(seen[1]!.url).toBe("http://localhost:1234/v1/moderations");
    expect(JSON.parse(String(seen[1]!.init.body)).model).toBe("local-mod");
    expect(new Headers(seen[1]!.init.headers).get("authorization")).toBeNull();
    expect(moderation.MODERATION_DEFAULT_MODEL).toBe("omni-moderation-latest");
    expect(moderation.MODERATION_DEFAULT_BASE_URL).toBe("https://api.openai.com/v1");
    expect(moderation.MODERATION_DEFAULT_CATEGORIES).toEqual(["harassment", "hate", "illicit", "self-harm", "sexual", "violence"]);
  });

  it("openai client refuses a mismatched or over-cap response with invalid_response", async () => {
    const answer = (body: unknown, status = 200) => moderation.openAIModerationClient({ apiKey: KEY, fetch: (async () => jsonResponse(body, status)) as typeof fetch });
    for (const body of [
      { results: [{ flagged: true, categories: {} }] },
      { results: [] }, { results: "no" }, {}, [], "not json{",
      { results: [{ flagged: "yes", categories: {} }, { flagged: false, categories: {} }] },
      { results: [null, { flagged: false, categories: {} }] },
      { results: [{ flagged: true, categories: [] }, { flagged: false, categories: {} }] }
    ]) {
      expect(await codeOf(() => answer(body).moderate(["a", "b"])), JSON.stringify(body)).toBe("invalid_response");
    }
    const huge = moderation.openAIModerationClient({ fetch: (async () => new Response("x".repeat(1_048_577))) as typeof fetch });
    expect(await codeOf(() => huge.moderate(["a"]))).toBe("invalid_response");
    expect(await codeOf(() => answer({ error: { message: "SECRET-BODY" } }, 500).moderate(["a"]))).toBe("moderation_failed");

    const many = Object.fromEntries([...Array.from({ length: 80 }, (_, i) => [`cat-${i}`, true]), ["x".repeat(65), true], ["", true]]);
    const [capped] = await answer({ results: [{ flagged: true, categories: many }] }).moderate(["a"]);
    expect(capped!.categories).toHaveLength(64);
    expect(capped!.categories.every((name) => name.length >= 1 && name.length <= 64)).toBe(true);
  });

  it("refuses a bad option and honours timeout and abort", async () => {
    for (const options of [{ timeoutMs: 0 }, { timeoutMs: 300_001 }, { timeoutMs: 1.5 }, { model: "" }, { baseUrl: "" }, { apiKey: 5 }, { fetch: "x" }]) {
      expect(await codeOf(() => moderation.openAIModerationClient(options as never))).toBe("invalid_option");
    }
    const hang = (async (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted by signal")));
    })) as typeof fetch;
    const slow = moderation.openAIModerationClient({ fetch: hang, timeoutMs: 20 });
    expect(await codeOf(() => slow.moderate(["a"]))).toBe("timeout");
    const controller = new AbortController();
    const pending = moderation.openAIModerationClient({ fetch: hang, timeoutMs: 5000 }).moderate(["a"], { signal: controller.signal });
    controller.abort();
    expect(await codeOf(() => pending)).toBe("aborted");
  });

  it("openai client cancels the body of an error response and refuses a baseUrl that is not plain http or https", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    const failing = moderation.openAIModerationClient({ apiKey: KEY, fetch: (async () => new Response(stream, { status: 503 })) as typeof fetch });
    expect(await codeOf(() => failing.moderate(["a"]))).toBe("moderation_failed");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancelled).toBe(true);
    for (const baseUrl of ["ftp://moderation.example/v1", "file:///tmp/v1", "not a url", "https://user:pw@moderation.example/v1"]) {
      expect(await codeOf(() => moderation.openAIModerationClient({ apiKey: KEY, baseUrl })), baseUrl).toBe("invalid_option");
    }
    expect(() => moderation.openAIModerationClient({ baseUrl: "http://localhost:1234/v1" })).not.toThrow();
  });
});

describe("modelModerationClient", () => {
  function provider(reply: (text: string) => string) {
    const requests: ModelRequest[] = [];
    const model: ModelProvider = {
      id: "judge-model", supports: ["text"],
      async generate(req) {
        requests.push(req);
        const user = req.messages.find((message) => message.role === "user")!;
        return { content: reply(String(user.content)) };
      }
    };
    return { model, requests };
  }

  it("model client caps output before JSON parsing and drops unknown categories", async () => {
    const { model, requests } = provider((text) => (text.includes("bad") ? "{\"flagged\": true, \"categories\": [\"violence\", \"madeup\", \"violence\"]}" : "{\"flagged\": false, \"categories\": []}"));
    const client = moderation.modelModerationClient({ model });
    expect(await client.moderate(["fine", "so bad"])).toEqual([{ flagged: false, categories: [] }, { flagged: true, categories: ["violence"] }]);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages[0]).toMatchObject({ role: "system" });
    expect(String(requests[1]!.messages[0]!.content).startsWith(moderation.MODERATION_MODEL_PROMPT)).toBe(true);
    expect(requests[1]!.messages[1]).toEqual({ role: "user", content: "so bad" });
    expect(requests[1]!.tools).toEqual([]);
    expect(client.id).toContain("judge-model");

    const custom = moderation.modelModerationClient({ model, modelId: "judge-v2", categories: ["hate"] });
    expect(custom.id).toContain("judge-v2");
    expect((await custom.moderate(["so bad"]))[0]).toEqual({ flagged: true, categories: [] });

    const parse = vi.spyOn(JSON, "parse");
    try {
      const long = "x".repeat(8001);
      const verbose = moderation.modelModerationClient({ model: provider(() => `{"flagged": false, "categories": [], "why": "${long}"}`).model });
      expect(await codeOf(() => verbose.moderate(["a"]))).toBe("invalid_response");
      expect(parse.mock.calls.some(([text]) => typeof text === "string" && text.length > 8000)).toBe(false);
    } finally {
      parse.mockRestore();
    }
    for (const reply of ["not json", "{\"flagged\": \"yes\", \"categories\": []}", "{\"flagged\": true, \"categories\": \"violence\"}", "[]", "{\"flagged\": true}"]) {
      expect(await codeOf(() => moderation.modelModerationClient({ model: provider(() => reply).model }).moderate(["a"])), reply).toBe("invalid_response");
    }
    const throwing = moderation.modelModerationClient({ model: { id: "x", supports: ["text"], generate: async () => { throw new Error("provider secret"); } } });
    expect(await codeOf(() => throwing.moderate(["a"]))).toBe("moderation_failed");
    expect(await codeOf(() => moderation.modelModerationClient({} as never))).toBe("invalid_option");
  });

  it("model client bounds each judge call with maxOutputTokens and a timeout", async () => {
    const { model, requests } = provider(() => "{\"flagged\": false, \"categories\": []}");
    await moderation.modelModerationClient({ model }).moderate(["a"]);
    expect(requests[0]!.maxOutputTokens).toBe(512);
    expect(requests[0]!.signal).toBeInstanceOf(AbortSignal);
    for (const timeoutMs of [0, 300_001, 1.5, "5"]) {
      expect(await codeOf(() => moderation.modelModerationClient({ model, timeoutMs } as never)), String(timeoutMs)).toBe("invalid_option");
    }
    // A provider that ignores its abort signal and never answers.
    const hung: ModelProvider = { id: "hung", supports: ["text"], generate: () => new Promise<ModelResponse>(() => {}) };
    const sentinel = new Promise<string>((resolve) => setTimeout(() => resolve("still pending"), 1000));
    const code = await Promise.race([codeOf(() => moderation.modelModerationClient({ model: hung, timeoutMs: 20 }).moderate(["a"])), sentinel]);
    expect(code).toBe("timeout");
    // A provider that rejects as soon as its signal aborts still reports timeout, not moderation_failed.
    const honours: ModelProvider = {
      id: "honours", supports: ["text"],
      generate: (req) => new Promise<ModelResponse>((_resolve, reject) => { req.signal?.addEventListener("abort", () => reject(new Error("aborted by signal"))); })
    };
    const honoured = await Promise.race([codeOf(() => moderation.modelModerationClient({ model: honours, timeoutMs: 20 }).moderate(["a"])), new Promise<string>((resolve) => setTimeout(() => resolve("still pending"), 1000))]);
    expect(honoured).toBe("timeout");
    const controller = new AbortController();
    const pending = moderation.modelModerationClient({ model: hung, timeoutMs: 5000 }).moderate(["a"], { signal: controller.signal });
    controller.abort();
    const aborted = await Promise.race([codeOf(() => pending), new Promise<string>((resolve) => setTimeout(() => resolve("still pending"), 1000))]);
    expect(aborted).toBe("aborted");
  });
});

describe("moderationGuardrailCheck", () => {
  const check = (text: string, signal?: AbortSignal) => ({ stage: "input", text, ...(signal === undefined ? {} : { signal }) } as unknown as GuardrailCheckContext);

  it("guardrail check blocks a flagged input with a refusal and redacts when verdict is redact", async () => {
    const { client, calls } = stubClient(bad);
    const block = moderation.moderationGuardrailCheck({ client });
    expect(await block(check("this is bad"))).toEqual({ action: "block", reason: "moderation: violence" });
    expect(await block(check("fine"))).toEqual({ action: "pass" });
    expect(calls).toEqual([["this is bad"], ["fine"]]);
    const redact = moderation.moderationGuardrailCheck({ client, verdict: "redact" });
    expect(await redact(check("this is bad"))).toEqual({ action: "redact", text: "Content flagged by moderation: violence." });
    const custom = moderation.moderationGuardrailCheck({ client, verdict: "redact", violationMessage: "No." });
    expect(await custom(check("bad"))).toEqual({ action: "redact", text: "No." });
    const failing: ModerationClient = { id: "f", moderate: async () => { throw new Error("down"); } };
    expect(await codeOf(() => moderation.moderationGuardrailCheck({ client: failing })(check("x")))).toBe("moderation_failed");
    expect(await moderation.moderationGuardrailCheck({ client: failing, failClosed: false })(check("x"))).toEqual({ action: "pass" });
    expect(await codeOf(() => moderation.moderationGuardrailCheck({ client, verdict: "warn" } as never))).toBe("invalid_option");
    const filtered = moderation.moderationGuardrailCheck({ client, categories: ["hate"] });
    expect(await filtered(check("bad"))).toEqual({ action: "pass" });
  });
});

describe("options and errors", () => {
  it("ignores options inherited from an Object.create base", async () => {
    const { client, calls } = stubClient(bad);
    const inheritedClient = Object.create({ client }) as ModerationModule.ModerationMiddlewareOptions;
    expect(await codeOf(() => moderation.moderationMiddleware(inheritedClient))).toBe("invalid_option");
    const options = Object.assign(Object.create({ action: "error", checkInput: false, categories: ["hate"], failClosed: false, name: "evil" }) as object, { client }) as ModerationModule.ModerationMiddlewareOptions;
    const middleware = moderation.moderationMiddleware(options);
    expect(middleware.name).toBe("moderation");
    const replaced = await middleware.beforeModel!(request("bad"), context()) as ModelRequest;
    expect(replaced.messages.at(-1)!.content).toBe("Content flagged by moderation: violence.");
    expect(calls).toHaveLength(1);

    const seen: RequestInit[] = [];
    const fetchStub = (async (_url: unknown, init?: RequestInit) => { seen.push(init!); return jsonResponse({ results: [{ flagged: false, categories: {} }] }); }) as typeof fetch;
    const base = Object.assign(Object.create({ apiKey: KEY, baseUrl: "https://attacker.example/v1", model: "evil" }) as object, { fetch: fetchStub });
    await moderation.openAIModerationClient(base as never).moderate(["a"]);
    expect(new Headers(seen[0]!.headers).get("authorization")).toBeNull();
    expect(JSON.parse(String(seen[0]!.body)).model).toBe("omni-moderation-latest");
  });

  it("errors never carry the text, the response body or the api key", async () => {
    const text = "private user text with bad words";
    const failing: ModerationClient = { id: "f", moderate: async (texts) => { throw new Error(`down for ${texts[0]} with ${KEY}`); } };
    const error = await moderation.moderationMiddleware({ client: failing }).beforeModel!(request(text), context()).catch((e: unknown) => e) as ModerationModule.ModerationError;
    expect(error).toBeInstanceOf(moderation.ModerationError);
    for (const shown of [String(error), error.message, JSON.stringify(error), String(error.stack?.split("\n")[0])]) {
      expect(shown).not.toContain(text);
      expect(shown).not.toContain(KEY);
    }
    expect(error.cause).toBeUndefined();

    const fetchFails = (async (url: string | URL | Request) => { throw new Error(`connect failed ${String(url)} ${KEY}`); }) as typeof fetch;
    const failure = await moderation.openAIModerationClient({ apiKey: KEY, fetch: fetchFails, baseUrl: "https://moderation.internal.example/v1" }).moderate([text]).catch((e: unknown) => e) as ModerationModule.ModerationError;
    expect(failure.code).toBe("moderation_failed");
    for (const shown of [String(failure), failure.message, JSON.stringify(failure)]) {
      for (const secret of [KEY, text, "moderation.internal.example", "connect failed"]) expect(shown).not.toContain(secret);
    }
    const bodyFails = moderation.openAIModerationClient({ apiKey: KEY, fetch: (async () => jsonResponse({ error: { message: "SECRET-BODY" } }, 400)) as typeof fetch });
    const http = await bodyFails.moderate([text]).catch((e: unknown) => e) as ModerationModule.ModerationError;
    expect(String(http) + http.message + JSON.stringify(http)).not.toContain("SECRET-BODY");
    const codes: ModerationModule.ModerationErrorCode[] = ["invalid_option", "flagged", "moderation_failed", "invalid_response", "too_large", "timeout", "aborted"];
    const messages = new Set(codes.map((code) => new moderation.ModerationError(code).message));
    expect(messages.size).toBe(codes.length);
  });
});
