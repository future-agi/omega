import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAgent, tool } from "../framework.js";
import { createProviderFromModel } from "../models.js";
import {
  createReplayFetch,
  expectationProblems,
  installReplayFetch,
  loadReplayFixture,
  viewRequest,
  withReplay,
  type ReplayFixture
} from "./replay-fetch.js";
import { replyExchange, vendorEndpoint } from "./wire-replies.js";
import { isTestFetch } from "../test-fetch-mark.js";

// The recorded fixtures are copies of the docs' examples/docs/_fixtures/<vendor>/tool-call.json.
const fixture = (name: string) => new URL(`../../test/fixtures/replay/${name}.json`, import.meta.url);
const MODELS = { openai: "openai:gpt-4o-mini", anthropic: "anthropic:claude-sonnet-4-6", google: "google:gemini-3.5-flash" } as const;

const add = () => tool({ name: "add", description: "Add two numbers.", inputSchema: { a: "number", b: "number" }, execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b }) });
const askMath = (model: string, streaming: "auto" | "off") =>
  runAgent({ name: "Math", instructions: "Use the add tool.", model, tools: [add()] }, "What is 27 + 15?", streaming === "off" ? { streaming: "off" } : {});

// An `anthropic:` spec goes to Anthropic's own API, so its request carries the default web search and web fetch server tools
// after the agent's own. The recorded replies are kept as they are; only this test's expectation of the first request changes.
const ANTHROPIC_WEB_TOOLS = ["web_search", "web_fetch"] as const;
function expectingDefaultServerTools(fixture: ReplayFixture): ReplayFixture {
  return {
    ...fixture,
    exchanges: fixture.exchanges.map((exchange) => exchange.request.expect?.tools === undefined ? exchange
      : { ...exchange, request: { ...exchange.request, expect: { ...exchange.request.expect, tools: [...exchange.request.expect.tools, ...ANTHROPIC_WEB_TOOLS] } } })
  };
}

const dir = mkdtempSync(join(tmpdir(), "omega-replay-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("withReplay runs the real vendor providers keyless", () => {
  for (const vendor of ["openai", "anthropic", "google"] as const) {
    for (const streaming of ["auto", "off"] as const) {
      it(`runAgent on ${MODELS[vendor]} against the recorded ${vendor} tool call (streaming ${streaming})`, async () => {
        const recorded = loadReplayFixture(fixture(`${vendor}-tool-call`));
        const { result, requests } = await withReplay(vendor === "anthropic" ? expectingDefaultServerTools(recorded) : recorded, () => askMath(MODELS[vendor], streaming));
        expect(result.content).toBe("27 + 15 = 42.");
        expect(result.toolResults.map((r) => [r.name, r.ok, r.content])).toEqual([["add", true, { sum: 42 }]]);
        expect(requests).toHaveLength(2);
        expect(requests[0]!.view.stream, "the runtime streams by default, and posts JSON with streaming off").toBe(streaming === "auto");
        expect(requests[0]!.view.tools).toEqual(vendor === "anthropic" ? ["add", ...ANTHROPIC_WEB_TOOLS] : ["add"]);
        expect(requests[0]!.view.system).toBe("Use the add tool.");
        expect(requests[1]!.view.toolResults.map((r) => r.output)).toEqual(['{"sum":42}']);
      });
    }
  }

  it("sends a Gemini thought signature returned with a tool call back on the next turn", async () => {
    const { requests } = await withReplay(loadReplayFixture(fixture("google-tool-call")), () => askMath(MODELS.google, "auto"));
    const messages = requests[1]!.body.messages as { role: string; tool_calls?: { extra_content?: unknown }[] }[];
    expect(messages.find((m) => m.role === "assistant")?.tool_calls?.[0]?.extra_content).toEqual({ google: { thought_signature: "c2lnbmF0dXJlLTAx" } });
  });

  it("redacts credential headers in the recorded requests", async () => {
    const replay = createReplayFetch({ exchanges: [replyExchange(MODELS.openai, { text: "hi" })] });
    const provider = createProviderFromModel(MODELS.openai, { apiKey: "sk-secret", fetch: replay.fetch });
    await provider.generate({ agent: { id: "a", name: "a", instructions: "", model: "m" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] });
    expect(replay.requests[0]!.headers.authorization).toBe("<redacted>");
    expect(JSON.stringify(replay.requests)).not.toContain("sk-secret");
  });
});

describe("the replay fails loudly when it should", () => {
  it("names the difference when a request does not match its exchange", async () => {
    const mismatch: ReplayFixture = { exchanges: [replyExchange(MODELS.openai, { text: "hi" }, { tools: ["add", "multiply"] })] };
    await expect(withReplay(mismatch, () => askMath(MODELS.openai, "auto"))).rejects.toThrow(
      /Wire replay failed:\n- request 1 \(responses\): tools were \["add"\], expected \["add","multiply"\]/
    );
  });

  it("fails a request to the wrong endpoint", async () => {
    const wrong: ReplayFixture = { exchanges: [replyExchange(MODELS.anthropic, { text: "hi" })] };
    await expect(withReplay(wrong, () => askMath(MODELS.openai, "auto"))).rejects.toThrow(
      /request 1 was POST https:\/\/api\.openai\.com\/v1\/responses; exchange 1 expects POST https:\/\/api\.anthropic\.com\/v1\/messages/
    );
  });

  it("fails when an exchange is never requested", async () => {
    const twice: ReplayFixture = { exchanges: [replyExchange(MODELS.openai, { id: "01", text: "one" }), replyExchange(MODELS.openai, { id: "02", text: "two" })] };
    await expect(withReplay(twice, () => runAgent({ name: "Echo", instructions: "Reply.", model: MODELS.openai, tools: [] }, "hi"))).rejects.toThrow(
      "Wire replay: the fixture has 2 exchange(s), but the run made 1 request(s)."
    );
  });

  it("fails a run that asks for more than the fixture holds, and restores fetch", async () => {
    const before = globalThis.fetch;
    const handle = installReplayFetch({ exchanges: [replyExchange(MODELS.openai, { text: "one" })] });
    expect(globalThis.fetch).not.toBe(before);
    try {
      const url = vendorEndpoint(MODELS.openai).url;
      const body = JSON.stringify({ model: "gpt-4o-mini", input: [{ role: "user", content: "hi" }] });
      expect((await fetch(url, { method: "POST", body })).status).toBe(200);
      await expect(fetch(url, { method: "POST", body })).rejects.toThrow(/the run made request 2 .* but the fixture has 1 exchange/);
    } finally {
      handle.restore();
    }
    expect(globalThis.fetch).toBe(before);
    expect(() => handle.assertDone()).toThrow(/Wire replay failed/);
  });

  it("explains an exchange with no body for what the provider asked", async () => {
    const replay = createReplayFetch({ exchanges: [{ request: { url: "https://api.openai.com/v1/responses" }, response: { json: {} } }] });
    await expect(replay.fetch("https://api.openai.com/v1/responses", { method: "POST", body: JSON.stringify({ model: "m", stream: true }) })).rejects.toThrow(
      "Wire replay: exchange 1: the provider asked for a stream, but the exchange has no `sse` body"
    );
  });

  it("refuses fixtures of the wrong shape before the run starts, and names the shapes it takes", async () => {
    // JavaScript callers get no type error first. Before this check, every case below failed on the first
    // request with "the run made request 1 (...), but the fixture has 1 exchange(s)".
    const shapes = "Pass a ReplayFixture { exchanges: [...] } or an array of them: wrap a list of exchanges as { exchanges }, and read a fixture file with loadReplayFixture(path).";
    const wrong = (value: unknown) => value as ReplayFixture;
    const exchanges = [replyExchange(MODELS.openai, { text: "one" })];
    const before = globalThis.fetch;
    let runs = 0;
    const run = async () => void runs++;
    const refusal = async (attempt: () => Promise<unknown>) => {
      const error = await attempt().then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(TypeError);
      return (error as TypeError).message;
    };

    expect(await refusal(() => withReplay(wrong(exchanges), run))).toBe(`Wire replay: fixtures[0] is an exchange, not a fixture. ${shapes}`);
    expect(await refusal(() => withReplay(wrong(exchanges[0]), run))).toBe(`Wire replay: fixtures is an exchange, not a fixture. ${shapes}`);
    expect(await refusal(() => withReplay(wrong("openai/tool-call"), run))).toBe(
      'Wire replay: fixtures is the string "openai/tool-call", not a fixture object ' +
        `(a fixture name is not resolved here). ${shapes}`
    );
    expect(runs, "the run never started").toBe(0);
    expect(globalThis.fetch, "nothing was installed").toBe(before);

    expect(await refusal(async () => createReplayFetch(wrong(null)))).toBe(`Wire replay: fixtures is null. ${shapes}`);
    expect(await refusal(async () => createReplayFetch(wrong({ exchanges: [{ request: {}, response: {} }] })))).toBe(
      `Wire replay: fixtures.exchanges[0] has no request.url. ${shapes}`
    );
    expect(await refusal(async () => installReplayFetch(wrong({ description: "no exchanges" })))).toBe(`Wire replay: fixtures[0] has no exchanges array. ${shapes}`);
    expect(globalThis.fetch).toBe(before);
    // An empty replay is still a replay: it proves a run makes no vendor request.
    expect(() => createReplayFetch([]).assertDone()).not.toThrow();
    expect(() => createReplayFetch({ exchanges: [] }).assertDone()).not.toThrow();
  });
});

describe("createReplayFetch", () => {
  it("serves a provider through createProviderFromModel(spec, { fetch }) without touching globalThis.fetch", async () => {
    const before = globalThis.fetch;
    const replay = createReplayFetch(expectingDefaultServerTools(loadReplayFixture(fixture("anthropic-tool-call"))));
    const provider = createProviderFromModel(MODELS.anthropic, { apiKey: "unused", fetch: replay.fetch });
    const result = await runAgent({ name: "Math", instructions: "Use the add tool.", model: provider.id, tools: [add()] }, "What is 27 + 15?", { providers: [provider] });
    expect(globalThis.fetch).toBe(before);
    expect(result.content).toBe("27 + 15 = 42.");
    replay.assertDone();
    expect(replay.requests.map((r) => r.view.wire)).toEqual(["anthropic-messages", "anthropic-messages"]);
  });

  it("marks its fetch as a test's stand-in, and installReplayFetch installs that marked fetch and restores the original", () => {
    expect(isTestFetch(createReplayFetch({ exchanges: [] }).fetch)).toBe(true);
    const before = globalThis.fetch;
    const handle = installReplayFetch({ exchanges: [] });
    try {
      expect(globalThis.fetch).not.toBe(before);
      expect(isTestFetch(globalThis.fetch)).toBe(true);
    } finally {
      handle.restore();
    }
    expect(globalThis.fetch).toBe(before);
    expect(isTestFetch(globalThis.fetch)).toBe(false);
  });

  it("passes loopback requests through", async () => {
    const server = createServer((_req, res) => res.end("local"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const replay = createReplayFetch({ exchanges: [] });
      expect(await (await replay.fetch(`http://127.0.0.1:${port}/`)).text()).toBe("local");
      expect(replay.requests).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("accepts several fixtures and plays their exchanges in order", async () => {
    const replay = createReplayFetch([{ exchanges: [replyExchange(MODELS.openai, { text: "one" })] }, { exchanges: [replyExchange(MODELS.openai, { text: "two" })] }]);
    const provider = createProviderFromModel(MODELS.openai, { apiKey: "k", fetch: replay.fetch });
    const req = { agent: { id: "a", name: "a", instructions: "", model: "m" }, messages: [{ role: "user" as const, content: "hi" }], tools: [], modalities: ["text" as const] };
    expect((await provider.generate(req)).content).toBe("one");
    expect((await provider.generate(req)).content).toBe("two");
    replay.assertDone();
  });

  it("gives requests that overlap one exchange each, in the order they were made", async () => {
    const replay = createReplayFetch({ exchanges: [replyExchange(MODELS.openai, { text: "one" }), replyExchange(MODELS.openai, { text: "two" })] });
    const post = (input: string) =>
      replay.fetch(vendorEndpoint(MODELS.openai).url, { method: "POST", body: JSON.stringify({ model: "gpt-4o-mini", input }) }).then((r) => r.json());
    const answers = (await Promise.all([post("first"), post("second")])) as { output: { content: { text: string }[] }[] }[];
    expect(answers.map((answer) => answer.output.at(-1)!.content[0]!.text)).toEqual(["one", "two"]);
    replay.assertDone();
  });
});

describe("loadReplayFixture, viewRequest and expectationProblems", () => {
  it("reads a fixture by path or URL and refuses one with no exchanges", () => {
    const path = join(dir, "empty.json");
    writeFileSync(path, JSON.stringify({ exchanges: [] }));
    expect(() => loadReplayFixture(path)).toThrow(`Fixture ${path} has no exchanges.`);
    expect(loadReplayFixture(fixture("openai-tool-call")).exchanges).toHaveLength(2);
  });

  it("reads the same view from all three wire formats", () => {
    const responses = viewRequest("https://api.openai.com/v1/responses", {
      model: "gpt-4o-mini", stream: true, instructions: "Be brief.", tools: [{ name: "add" }],
      input: [{ role: "user", content: "hi" }, { type: "function_call_output", call_id: "c1", output: "{\"sum\":3}" }]
    });
    expect(responses).toEqual({ wire: "responses", model: "gpt-4o-mini", stream: true, system: "Be brief.", tools: ["add"], messages: [{ role: "user", text: "hi" }], toolResults: [{ callId: "c1", output: "{\"sum\":3}" }] });
    const chat = viewRequest("https://api.groq.com/openai/v1/chat/completions", {
      model: "m", messages: [{ role: "system", content: "Be brief." }, { role: "user", content: [{ type: "text", text: "hi" }] }, { role: "tool", tool_call_id: "c1", content: "ok" }],
      tools: [{ type: "function", function: { name: "add" } }]
    });
    expect(chat).toMatchObject({ wire: "chat-completions", stream: false, system: "Be brief.", tools: ["add"], messages: [{ role: "user", text: "hi" }], toolResults: [{ callId: "c1", output: "ok" }] });
    const anthropic = viewRequest("https://api.anthropic.com/v1/messages", {
      model: "c", system: "Be brief.", messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }, { type: "text", text: "and?" }] }]
    });
    expect(anthropic).toMatchObject({ wire: "anthropic-messages", system: "Be brief.", messages: [{ role: "user", text: "and?" }], toolResults: [{ callId: "c1", output: "ok" }] });
    expect(() => viewRequest("https://example.com/v2/other", {})).toThrow("the path is not /responses, /chat/completions or /v1/messages");
  });

  it("reads the system text a GPT-6 model gets as a developer message", async () => {
    const replay = createReplayFetch({ exchanges: [replyExchange("openai:gpt-6.2-sol", { text: "ok" }, { system: "Be brief." })] });
    const provider = createProviderFromModel("openai:gpt-6.2-sol", { apiKey: "k", fetch: replay.fetch });
    await provider.generate({ agent: { id: "a", name: "a", instructions: "", model: "m" }, messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "hi" }, { role: "system", content: "Last turn." }], tools: [], modalities: ["text"] });
    replay.assertDone();
    // A later one is a notice, which stays a message as with every other model.
    expect(replay.requests[0]!.view).toMatchObject({ system: "Be brief.", messages: [{ role: "user", text: "hi" }, { role: "developer", text: "Last turn." }] });
  });

  it("shows the system prompt as system for every OpenAI model, also where it is sent as the first developer message", async () => {
    for (const model of ["openai:gpt-4o-mini", "openai:gpt-6.2-sol", "openai:gpt-6.3-astra"]) {
      const exchange = replyExchange(model, { text: "Hello." }, { system: "Be brief.", userIncludes: ["hi"] });
      const { requests } = await withReplay({ exchanges: [exchange] }, () => runAgent({ name: "Brief", instructions: "Be brief.", model }, "hi"));
      expect(requests[0]!.view, model).toMatchObject({ system: "Be brief.", messages: [{ role: "user", text: "hi" }] });
    }
  });

  it("takes only the developer messages at the start for the system prompt, and only where Omega puts it there itself", () => {
    const constant = "Follow the developer instructions and complete the user request accurately.";
    const input = [{ role: "developer", content: "Be brief." }, { role: "developer", content: "Be kind." }, { role: "user", content: "hi" }, { role: "developer", content: "One turn left." }];
    const view = (url: string, body: Record<string, unknown>) => viewRequest(url, { model: "gpt-6.3-astra", instructions: constant, input, ...body });
    expect(view("https://api.openai.com/v1/responses", {})).toMatchObject({
      system: "Be brief.\n\nBe kind.", messages: [{ role: "user", text: "hi" }, { role: "developer", text: "One turn left." }]
    });
    for (const other of [
      view("https://gateway.example.test/v1/responses", {}), view("https://api.openai.com/v1/responses", { model: "gpt-4o" }),
      view("https://api.openai.com/v1/responses", { previous_response_id: "resp_1" })
    ]) expect(other).toMatchObject({ system: constant, messages: [{ role: "developer" }, { role: "developer" }, { role: "user" }, { role: "developer" }] });
    expect(view("https://api.openai.com/v1/responses", { input: [{ role: "user", content: "hi" }] })).toMatchObject({ system: constant, messages: [{ role: "user" }] });
    expect(view("https://api.openai.com/v1/responses", { instructions: "Mine." })).toMatchObject({ system: "Mine.", messages: [{ role: "developer" }, { role: "developer" }, { role: "user" }, { role: "developer" }] });
  });

  it("lists every expectation a request misses, as sentences", () => {
    const view = viewRequest("https://api.openai.com/v1/responses", { model: "a", input: [{ role: "user", content: "hi" }], temperature: 1 });
    expect(expectationProblems(view, { temperature: 1 }, { model: "b", stream: true, userIncludes: ["bye"], toolResultIncludes: ["x"], body: { temperature: 0.2 } })).toEqual([
      'model was "a", expected "b"',
      "stream was false, expected true",
      'no user message contains "bye"',
      'no tool result contains "x"',
      "body.temperature was 1, expected 0.2"
    ]);
  });
});
