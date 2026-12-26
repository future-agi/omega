import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type JsonObject,
  type JsonValue,
  type ModelRequest,
} from "./index.js";

// GitHub Copilot answers for a Claude model, when it does not stream, with one turn split over several choices: the words in the first and
// every tool call in one of its own, each with `finish_reason: "tool_calls"` and without an index. These are its answers as others have
// captured them (karthink/gptel#1284, alibaba/open-code-review#1871); no account was asked here.

const agent: AgentSpec = {
  id: "a",
  name: "a",
  instructions: "x",
  model: "github-copilot",
  tools: ["file.find", "code.search"],
  sandbox: { mode: "none" },
};
const tools = ["file.find", "code.search"].map((name) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
}));

const call = (id: string, name: string, q: string): JsonObject => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify({ q }) },
});
const part = (
  message: JsonObject,
  more: JsonObject = { finish_reason: "tool_calls" },
): JsonObject => ({
  ...more,
  message: { role: "assistant", ...message },
});
const WORDS = "I'll look at both.";
const find = call("t1", "file_find", "shop");
const search = call("t2", "code_search", "price");

/** A provider whose first answers are these, and then a last one with words only. */
function copilot(answers: readonly JsonValue[], extraBody?: JsonObject) {
  const bodies: JsonObject[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "github-copilot",
    model: "claude-sonnet-5.6",
    baseUrl: "https://api.githubcopilot.test",
    apiKey: "made-up",
    ...(extraBody !== undefined ? { extraBody } : {}),
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as JsonObject);
      const last = [part({ content: "Both are there." }, { finish_reason: "stop" })];
      const choices = bodies.length <= answers.length ? answers[bodies.length - 1] : last;
      return Response.json({ id: "msg_1", model: "claude-sonnet-5.6", choices });
    },
  });
  return { provider, bodies };
}

const ask = async (choices: JsonValue, extraBody?: JsonObject) => {
  const request = {
    agent,
    messages: [{ role: "user", content: "look" }],
    tools,
    modalities: ["text"],
  } as unknown as ModelRequest;
  const { content, toolCalls } = await copilot([choices], extraBody).provider.generate(request);
  return {
    content,
    calls: (toolCalls ?? []).map(({ id, name, arguments: input }) => [id, name, input]),
  };
};
const FIND = ["t1", "file.find", { q: "shop" }];
const SEARCH = ["t2", "code.search", { q: "price" }];

describe("a turn that is split over several choices", () => {
  it("has the words of the first and the tool calls of all, in their order", async () => {
    const both = { content: WORDS, calls: [FIND, SEARCH] };
    expect(
      await ask([
        part({ content: WORDS }),
        part({ tool_calls: [find] }),
        part({ tool_calls: [search] }),
      ]),
    ).toEqual(both);
    // Without words the first choice is a call already.
    expect(await ask([part({ tool_calls: [find] }), part({ tool_calls: [search] })])).toEqual({
      ...both,
      content: "",
    });
    // LiteLLM splits a turn too: with an index, and the first part ends with "stop".
    const second = part(
      { content: null, tool_calls: [find, search] },
      { index: 1, finish_reason: "tool_calls" },
    );
    expect(
      await ask([part({ content: WORDS }, { index: 0, finish_reason: "stop" }), second]),
    ).toEqual(both);
    // The words are not lost when they stand behind a call.
    expect(
      await ask([part({ content: null, tool_calls: [find] }), part({ content: WORDS })]),
    ).toEqual({ content: WORDS, calls: [FIND] });
  });

  it("has a call that stands in two of them once, and nothing that is no call", async () => {
    const twice = [
      part({ content: WORDS, tool_calls: [find] }),
      part({ tool_calls: [find] }),
      part({ tool_calls: [null, search] }),
    ];
    expect(await ask(twice)).toEqual({ content: WORDS, calls: [FIND, SEARCH] });
    // Two calls without an id are two.
    const nameless = [
      part({ tool_calls: [{ ...find, id: "" }] }),
      part({ tool_calls: [{ ...search, id: "" }] }),
    ];
    expect((await ask(nameless)).calls.map(([, name]) => name)).toEqual([
      "file.find",
      "code.search",
    ]);
  });

  it("runs every tool, and the next request holds one turn with both calls and both results", async () => {
    const { provider, bodies } = copilot([
      [part({ content: WORDS }), part({ tool_calls: [find] }), part({ tool_calls: [search] })],
    ]);
    const ran: JsonValue[] = [];
    const registry = new ToolRegistry();
    for (const tool of tools)
      registry.register({
        ...tool,
        mutating: false,
        annotations: { approval: { mode: "never" } },
        execute(input) {
          ran.push([tool.name, input as JsonValue]);
          return `${tool.name} is done`;
        },
      });
    const providers = new ProviderRegistry().register(provider);
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers, tools: registry, trace, streaming: "off" });
    expect((await runtime.run(agent, { input: "look" })).content).toBe("Both are there.");
    expect(ran).toMatchObject([FIND, SEARCH].map(([, ...ofCall]) => ofCall));
    expect(bodies).toHaveLength(2);
    const sent = bodies[1]!.messages as JsonObject[];
    const turn = sent.filter(({ role }) => role === "assistant" || role === "tool");
    expect(turn).toMatchObject([
      { role: "assistant", content: WORDS, tool_calls: [{ id: "t1" }, { id: "t2" }] },
      { role: "tool", tool_call_id: "t1" },
      { role: "tool", tool_call_id: "t2" },
    ]);
  });
});

describe("several choices that are answers to choose from", () => {
  const one = part(
    { content: "One.", tool_calls: [find] },
    { index: 0, finish_reason: "tool_calls" },
  );
  const other = part(
    { content: "Other.", tool_calls: [search] },
    { index: 1, finish_reason: "tool_calls" },
  );

  it("the first one counts, as before, when the caller asked for more than one", async () => {
    expect(await ask([one, other], { n: 2 })).toEqual({ content: "One.", calls: [FIND] });
  });

  it("the first one counts when a later one is a whole answer too, though nobody asked for it", async () => {
    expect(await ask([one, other])).toEqual({ content: "One.", calls: [FIND] });
    const done = part({ content: "All is done." }, { index: 0, finish_reason: "stop" });
    expect(await ask([done, other])).toEqual({ content: "All is done.", calls: [] });
  });

  it("the first one counts when none of them calls a tool", async () => {
    expect(await ask([part({ content: "One." }), part({ content: "Other." })])).toEqual({
      content: "One.",
      calls: [],
    });
    expect(await ask([part({ content: "" }), part({ content: "Other." })])).toEqual({
      content: "",
      calls: [],
    });
  });

  it("an answer with nothing in it stays one", async () => {
    for (const choices of [
      [],
      null,
      [null],
      [{}],
      [{ message: null }, { message: { tool_calls: null } }],
    ])
      expect(await ask(choices), JSON.stringify(choices)).toEqual({ content: "", calls: [] });
  });
});
