import { describe, expect, it } from "vitest";
import { createBedrockConverseFake } from "../test/bedrock-converse-fake.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import {
  CUT_ANSWER_LAST_NUDGE,
  CUT_ANSWER_NUDGE,
  CUT_ANSWER_QUESTION,
  repeatedStartLength,
} from "./cut-answer.js";
import { agent as defineAgent, createOmega, jsonObjectOutput } from "./framework.js";
import {
  AnthropicMessagesProvider,
  ProviderRegistry,
  StructuredResponsesProvider,
} from "./models.js";
import { OmegaRuntime, type OmegaRuntimeOptions, type OmegaRuntimeRunOptions } from "./runtime.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { createSpendBudgetedModelProvider, createSpendBudgetLedger } from "./spend-budget.js";
import { THINKING_ONLY_METADATA } from "./thinking-only-reask.js";
import { ToolRegistry } from "./tools.js";
import type {
  AgentSpec,
  Message,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
} from "./types.js";

const spec: AgentSpec = {
  id: "writer",
  name: "Writer",
  instructions: "Write.",
  model: "scripted",
  tools: ["look"],
  sandbox: { mode: "none" },
};
const look = {
  name: "look",
  description: "Look something up.",
  inputSchema: { type: "object", properties: {} },
  annotations: { readOnly: true },
  execute: () => "seen",
} as const;
const cut = (content: string, reason = "length"): ModelResponse => ({
  content,
  raw: { finish_reason: reason },
});
const whole = (content: string): ModelResponse => ({ content, raw: { finish_reason: "stop" } });
const lookCall = (content = ""): ModelResponse => ({
  content,
  toolCalls: [{ id: "c1", name: "look", arguments: {} }],
  raw: { finish_reason: "tool_calls" },
});
const thinking = (reason = "length"): ModelResponse => ({
  content: "",
  raw: { finish_reason: reason },
  metadata: { ...THINKING_ONLY_METADATA },
});
const LENGTH_CUT = { reason: "output_limit", providerStopReason: "length" };

interface Seen {
  readonly kind: string;
  readonly turn: number;
  readonly text: string;
  readonly provisional: boolean;
}

/** What a program keeps that adds every delta and drops the turn of each retraction. */
function kept(events: readonly Seen[]): string {
  let texts: { turn: number; text: string }[] = [];
  for (const { kind, turn, text } of events) {
    if (kind === "model.stream.delta") texts.push({ turn, text });
    if (kind === "model.stream.retracted") texts = texts.filter((entry) => entry.turn !== turn);
  }
  return texts.map(({ text }) => text).join("");
}

async function run(
  replies: readonly (ModelResponse | Error)[],
  options: {
    readonly run?: OmegaRuntimeRunOptions;
    readonly runtime?: Partial<OmegaRuntimeOptions>;
    readonly agent?: Partial<AgentSpec>;
    readonly history?: Message[];
    readonly provider?: Partial<ModelProvider>;
    readonly wrap?: (provider: ModelProvider) => ModelProvider;
  } = {},
) {
  const requests: ModelRequest[] = [];
  const events: Seen[] = [];
  const next = (request: ModelRequest): ModelResponse => {
    requests.push({ ...request, messages: [...request.messages] });
    const reply = replies[requests.length - 1];
    if (reply === undefined) throw new Error("Unexpected extra model call.");
    if (reply instanceof Error) throw reply;
    return structuredClone(reply);
  };
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    ...options.provider,
    async generate(request) {
      return next(request);
    },
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      const response = next(request);
      const text = typeof response.content === "string" ? response.content : "";
      yield { kind: "model.stream.started" };
      for (let index = 0; index < text.length; index += 7)
        yield { kind: "model.stream.delta", content: text.slice(index, index + 7) };
      yield { kind: "model.stream.completed", response };
    },
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(options.wrap?.(provider) ?? provider),
    tools: new ToolRegistry().register(look),
    maxTurns: 10,
    ...options.runtime,
  });
  const output = await runtime.run(
    { ...spec, ...options.agent },
    { input: "Write it", ...(options.history ? { history: options.history } : {}) },
    {
      onModelStreamEvent: (event, context) =>
        void events.push({
          kind: event.kind,
          turn: context.turn,
          text: typeof event.content === "string" ? event.content : "",
          provisional: context.provisional === true,
        }),
      ...options.run,
    },
  );
  const conversation = output.messages
    .filter((message) => message.role !== "system")
    .map(({ role, content }) => [role, content]);
  return {
    output,
    requests,
    events,
    conversation,
    last: (index: number) =>
      requests[index]!.messages.filter((message) => message.role !== "system").at(-1)!.content,
  };
}

describe("a reply cut at the output limit is continued, not replaced", () => {
  it.each([
    ["in a word", ["Chapter one. The kee", "per lit the lamp."]],
    ["in a code block", ["```js\nconst answer = 4", "2;\n```\n"]],
    ["in a table", ["| a | b |\n|---|---|\n| 1 ", "| 2 |\n"]],
    ["twice", ["one tw", "o three fo", "ur five"]],
  ])("joins the parts in order when it is cut %s", async (_where, parts) => {
    const text = parts.join("");
    const { output, requests, events, conversation, last } = await run([
      ...parts.slice(0, -1).map((part) => cut(part)),
      whole(parts.at(-1)!),
    ]);
    expect(output.content).toBe(text);
    expect(output.outputTruncation).toBeUndefined();
    expect(kept(events)).toBe(text);
    expect(events.filter((event) => event.kind === "model.stream.retracted")).toEqual([]);
    expect(conversation).toEqual([
      ["user", "Write it"],
      ["assistant", text],
    ]);
    expect(requests).toHaveLength(parts.length);
    expect(last(1)).toBe(CUT_ANSWER_QUESTION);
    expect(
      requests
        .at(-1)!
        .messages.filter((message) => message.role === "assistant")
        .map((message) => message.content),
    ).toEqual(parts.slice(0, -1));
  });

  it("asks at most twice, then delivers the joined text marked as cut", async () => {
    const { output, requests, conversation, events } = await run([
      cut("one "),
      cut("two "),
      cut("three"),
    ]);
    expect(requests).toHaveLength(3);
    expect(output.content).toBe("one two three");
    expect(output.outputTruncation).toEqual(LENGTH_CUT);
    expect(conversation).toEqual([
      ["user", "Write it"],
      ["assistant", "one two three"],
    ]);
    expect(kept(events)).toBe("one two three");
  });

  it.each([
    ["the model call limit", { maxModelCalls: 3 }],
    ["the turn limit", { maxTurns: 2 }],
  ])("keeps every part at %s", async (_limit, runtime) => {
    const { output, requests } = await run([cut("one "), cut("two")], { runtime });
    expect(requests).toHaveLength(2);
    expect(output).toMatchObject({ content: "one two", outputTruncation: LENGTH_CUT });
  });

  it("does not tell the model to conclude while it goes on with a cut answer", async () => {
    const { requests } = await run([cut("one "), whole("two")], { runtime: { maxTurns: 2 } });
    expect(JSON.stringify(requests[1]!.messages)).not.toMatch(
      /CONCLUDE NOW|final summary|REASONING LOOP/u,
    );
  });

  it("delivers the parts so far when the cost limit ends the next call", async () => {
    const used = { inputTokens: 10, outputTokens: 10, totalTokens: 20 };
    const ledger = createSpendBudgetLedger({
      policy: {
        maxRunTokens: 60,
        priceTable: { scripted: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } },
      },
    });
    const { output, events } = await run(
      [
        { ...cut("one "), usage: used },
        { ...whole("two"), usage: { inputTokens: 10, outputTokens: 90, totalTokens: 100 } },
      ],
      {
        provider: {
          billing: "paid",
          honorsMaxOutputTokens: true,
          hardBudget: { estimateInputTokens: () => 10 },
        },
        wrap: (provider) => createSpendBudgetedModelProvider(provider, ledger),
      },
    );
    expect(output.content).toBe(kept(events));
    expect(output.content).toMatch(/^one /u);
    expect(output.outputTruncation).toEqual(LENGTH_CUT);
  });

  it("keeps the parts when the model has nothing more to say", async () => {
    const { output, requests, conversation, last } = await run([
      cut("one "),
      thinking(),
      thinking("stop"),
      thinking("stop"),
      whole(""),
    ]);
    expect(requests).toHaveLength(5);
    expect(last(2)).toBe(CUT_ANSWER_NUDGE);
    expect(last(4)).toBe(CUT_ANSWER_LAST_NUDGE);
    expect(output).toMatchObject({ content: "one ", outputTruncation: LENGTH_CUT });
    expect(conversation).toEqual([
      ["user", "Write it"],
      ["assistant", "one "],
    ]);
  });

  const refused: ModelResponse = { content: "", raw: { finish_reason: "MALFORMED_FUNCTION_CALL" } };

  it.each([
    ["an empty reply", [whole("")]],
    ["thinking alone, three times", [thinking("stop"), thinking("stop"), thinking("stop")]],
    ["two tool calls the provider refused", [refused, refused]],
  ])("goes on in the run's final call after %s", async (_what, silent) => {
    const saved: Message[][] = [];
    const { output, requests, events, conversation, last } = await run(
      [cut("one "), ...silent, whole("two")],
      { run: { onTurnCommitted: ({ messages }) => void saved.push([...messages]) } },
    );
    expect(requests).toHaveLength(silent.length + 2);
    expect(last(silent.length + 1)).toBe(CUT_ANSWER_LAST_NUDGE);
    const system = requests.at(-1)!.messages.filter((message) => message.role === "system");
    expect(system.at(-1)!.content).toBe(CUT_ANSWER_LAST_NUDGE);
    expect(output.content).toBe("one two");
    expect(output.outputTruncation).toBeUndefined();
    expect(kept(events)).toBe("one two");
    expect(conversation).toEqual([
      ["user", "Write it"],
      ["assistant", "one two"],
    ]);
    for (const messages of saved)
      expect(output.messages.slice(0, messages.length)).toEqual(messages);
  });

  it("asks no more after the final call, and makes none without a model call left", async () => {
    for (const final of [whole(""), cut("two"), thinking()]) {
      const { output, requests, events } = await run([cut("one "), whole(""), final]);
      expect(requests).toHaveLength(3);
      expect(output.content).toBe(`one ${final.content as string}`);
      expect(output.outputTruncation).toEqual(LENGTH_CUT);
      expect(kept(events)).toBe(output.content);
    }
    const askAgain: RuntimeMiddleware = {
      name: "ask-again",
      async wrapModelCall(request, next) {
        const reply = await next(request);
        return reply.content === "" ? await next(request) : reply;
      },
    };
    const limited = await run([cut("one "), whole(""), whole("")], {
      runtime: { maxModelCalls: 3, middleware: [askAgain] },
    });
    expect(limited.output).toMatchObject({ content: "one ", outputTruncation: LENGTH_CUT });
  });

  it("keeps a part that is only white space", async () => {
    const { output, events, conversation } = await run([cut("one."), cut("\n\n"), whole("two.")]);
    expect(output.content).toBe("one.\n\ntwo.");
    expect(kept(events)).toBe(output.content);
    expect(conversation.at(-1)).toEqual(["assistant", "one.\n\ntwo."]);
  });

  it("goes on after a reply that was cut while thinking", async () => {
    const { output, conversation } = await run([cut("one "), thinking(), whole("two")]);
    expect(output.content).toBe("one two");
    expect(output.outputTruncation).toBeUndefined();
    expect(conversation).toEqual([
      ["user", "Write it"],
      ["assistant", "one two"],
    ]);
  });

  it("keeps the first part as text before the step when the model calls a tool instead", async () => {
    const { output, conversation, events } = await run([
      cut("Let me lo"),
      lookCall(),
      whole("It is done."),
    ]);
    expect(output.content).toBe("It is done.");
    expect(conversation).toEqual([
      ["user", "Write it"],
      ["assistant", "Let me lo"],
      ["user", CUT_ANSWER_QUESTION],
      ["assistant", ""],
      ["tool", expect.anything()],
      ["assistant", "It is done."],
    ]);
    expect(kept(events)).toBe("Let me loIt is done.");
  });

  it("goes on with an answer that is cut after a tool step", async () => {
    const { output, events } = await run([lookCall("Looking."), cut("one "), whole("two")]);
    expect(output.content).toBe("one two");
    expect(kept(events)).toBe("Looking.one two");
  });

  it("keeps the documented behaviour of a caller that chose another one", async () => {
    await expect(run([cut("one ")], { run: { failOnOutputTruncation: true } })).rejects.toThrow();
    const smaller = await run([cut("one "), whole("Everything again, shorter.")], {
      run: { continueOnOutputTruncation: true },
    });
    expect(smaller.output.content).toBe("Everything again, shorter.");
  });
});

describe("a repeated end of the last part", () => {
  const before =
    "The lamp was lit at dusk. The keeper of the light wrote down what the sea did that night, and the wi";
  const repeat = "The keeper of the light wrote down what the sea did that night, and the wi";

  it("is left out of the answer, the stream and the transcript", async () => {
    const { output, events, conversation } = await run([cut(before), whole(`${repeat}nd rose.`)]);
    expect(output.content).toBe(`${before}nd rose.`);
    expect(kept(events)).toBe(`${before}nd rose.`);
    expect(conversation.at(-1)).toEqual(["assistant", `${before}nd rose.`]);
  });

  it("is left alone when it is short, differs, or fits in more than one place", () => {
    expect(repeatedStartLength(before, "and the wind rose.")).toBe(0);
    expect(repeatedStartLength(before, repeat.replace("sea", "Sea"))).toBe(0);
    expect(repeatedStartLength("-".repeat(200), "-".repeat(90))).toBe(0);
    expect(repeatedStartLength(before, `${repeat}nd`)).toBe(repeat.length);
  });

  it("does not hold back text that only starts like it", async () => {
    const { output, events } = await run([cut(before), whole("The keeper of the light slept.")]);
    expect(output.content).toBe(`${before}The keeper of the light slept.`);
    expect(kept(events)).toBe(output.content);
    const short = await run([cut(before), whole("The keeper")]);
    expect(kept(short.events)).toBe(`${before}The keeper`);
  });
});

describe("the parts with limits, checks and structured answers", () => {
  it("holds the whole answer to the byte limit", async () => {
    const { output, events, requests } = await run([cut("12345678"), whole("90abcdef")], {
      run: { outputTruncation: 12 },
    });
    expect(output.content).toBe("1234567890ab");
    expect(output.outputTruncation).toEqual({
      reason: "byte_limit",
      limitBytes: 12,
      keptBytes: 12,
      originalBytes: 16,
    });
    expect(kept(events)).toBe("1234567890ab");
    expect(requests[1]!.outputByteLimit).toBe(4);
    const full = await run([cut("123456789012")], { run: { outputTruncation: 12 } });
    expect(full.requests).toHaveLength(1);
    const filled = await run([cut("1234567890"), cut("  ")], { run: { outputTruncation: 12 } });
    expect(filled.requests).toHaveLength(2);
    expect(filled.output.content).toBe("1234567890  ");
  });

  it("shows an output check the whole answer, and streams what it lets through once", async () => {
    const checked: string[] = [];
    const { output, events } = await run([cut("the code is 12"), whole("34, keep it")], {
      agent: { guardrails: [{ id: "codes", description: "Hide codes.", severity: "block" }] },
      runtime: {
        guardrailChecks: [
          {
            id: "codes",
            stages: ["output"],
            check: ({ text }) => {
              checked.push(text);
              return text.includes("1234")
                ? { action: "redact", text: text.replace("1234", "****") }
                : { action: "pass" };
            },
          },
        ],
      },
    });
    expect(checked).toEqual(["the code is 1234, keep it"]);
    expect(output.content).toBe("the code is ****, keep it");
    expect(kept(events)).toBe("the code is ****, keep it");
  });

  const accept = {
    protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
    verdict: "likely_correct",
    accept: true,
  } as const;
  const refute = {
    protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
    verdict: "likely_wrong",
    accept: false,
    refutation: "Not yet.",
  } as const;

  it.each([false, true])(
    "verifies the whole answer and keeps its stream (live draft: %s)",
    async (streamReadOnlyVerificationTurns) => {
      const claims: string[] = [];
      const { output, events } = await run([cut("one "), whole("two")], {
        run: { streamReadOnlyVerificationTurns },
        runtime: {
          adversarialVerify: {
            maxRetries: 0,
            verifier: {
              async verify(input) {
                claims.push(JSON.stringify(input));
                return accept;
              },
            },
          },
        },
      });
      expect(output.content).toBe("one two");
      expect(claims).toHaveLength(1);
      expect(claims[0]).toContain("one two");
      expect(
        events
          .filter((event) => event.kind === "model.stream.delta")
          .map((event) => event.text)
          .join(""),
      ).toBe("one two");
      expect(events.filter((event) => event.kind === "model.stream.retracted")).toEqual([]);
    },
  );

  it("takes back every part of a draft the verifier refuted", async () => {
    let verdicts = 0;
    const { output, events, conversation } = await run(
      [cut("one "), whole("two"), whole("A better answer.")],
      {
        run: { streamReadOnlyVerificationTurns: true },
        runtime: {
          adversarialVerify: {
            maxRetries: 1,
            verifier: {
              async verify() {
                verdicts += 1;
                return verdicts === 1 ? refute : accept;
              },
            },
          },
        },
      },
    );
    expect(output.content).toBe("A better answer.");
    expect(kept(events)).toBe("A better answer.");
    expect(conversation[1]).toEqual(["assistant", "one two"]);
  });

  it("parses a structured answer from the joined text, and takes one that was written again", async () => {
    const agent = {
      metadata: { omega: { framework: { output: { schema: { type: "object" } } } } },
    };
    const joined = await run([cut('{"title":"On'), whole('e"}')], { agent });
    expect(joined.output.content).toBe('{"title":"One"}');
    const again = await run([cut('{"title":"On'), whole('{"title":"One"}')], { agent });
    expect(again.output.content).toBe('{"title":"One"}');
    expect(kept(again.events)).toBe('{"title":"One"}');
  });

  it("gives runJson the value after a cut and an empty reply, without a repair", async () => {
    const replies = [cut('{"title":"The kee'), whole(""), whole('{"title":"One"}')];
    let calls = 0;
    const app = createOmega({
      providers: [{ id: "scripted", supports: ["text"], generate: async () => replies[calls++]! }],
      tools: [look],
      agents: [
        defineAgent({
          name: "Writer",
          instructions: "Write.",
          model: "scripted",
          tools: ["look"],
          output: jsonObjectOutput({ title: { type: "string" } }),
        }),
      ],
    });
    expect((await app.runJson("Go", { maxRepairs: 0 })).value).toEqual({ title: "One" });
    expect(calls).toBe(3);
  });

  const wholeValue = '{"title":"The keeper","items":["one","two"]}';
  const jsonAnswer = { [Symbol.for("omega.agent.jsonAnswer")]: true };

  it.each([
    ["in a string", {}, '{"title":"The keeper of the light","items":["one","tw'],
    ["between two items", {}, '{"title":"The keeper","items":["one",'],
    ["in a code block", {}, '```json\n{"title":"The keeper of the light"'],
    ["after a sentence, when the caller reads JSON", jsonAnswer, "First I look at what he wr"],
    ["right behind an opening code fence, when the caller reads JSON", jsonAnswer, "```json\n"],
  ])(
    "takes a JSON value that was cut %s and written again in other words",
    async (_where, agent, first) => {
      const { output, events, conversation, requests } = await run(
        [cut(first), whole(wholeValue)],
        { agent },
      );
      expect(requests).toHaveLength(2);
      expect(output.content).toBe(wholeValue);
      expect(output.outputTruncation).toBeUndefined();
      expect(kept(events)).toBe(wholeValue);
      expect(conversation.at(-1)).toEqual(["assistant", wholeValue]);
    },
  );

  it("takes a JSON string that was written again, and goes on with one that was not", async () => {
    const agent = jsonAnswer;
    expect((await run([cut('"The long ta'), whole('"A tale"')], { agent })).output.content).toBe(
      '"A tale"',
    );
    expect((await run([cut('"The long ta'), whole('le"')], { agent })).output.content).toBe(
      '"The long tale"',
    );
  });

  it.each([
    ["true", "I think that the"],
    ["null", "I think that the"],
    ["42", "Let me count the items one by one: one, two"],
    [" -1.5e3\n", "The sum of the th"],
  ])(
    "takes the plain value %j after a sentence, when the caller reads JSON",
    async (value, first) => {
      const schema = { metadata: { omega: { framework: { output: { schema: {} } } } } };
      for (const agent of [jsonAnswer, schema]) {
        const { output, events, requests } = await run([cut(first), whole(value)], { agent });
        expect(requests).toHaveLength(2);
        expect(output.content).toBe(value);
        expect(kept(events)).toBe(value);
      }
      expect((await run([cut(first), whole(value)])).output.content).toBe(first + value);
    },
  );

  it("streams the start of a value that was written again, also when it repeats the cut one", async () => {
    const value = '{"title":"The keeper of the light and of the lamp","items":["one"]}';
    const first = `Here is the value: ${value.slice(0, 60)}`;
    const { output, events } = await run([cut(first), whole(value)], { agent: jsonAnswer });
    expect(output.content).toBe(value);
    expect(kept(events)).toBe(value);
  });

  it("goes on with a plain value that was cut", async () => {
    const { output } = await run([cut("4"), whole("2")], { agent: jsonAnswer });
    expect(output.content).toBe("42");
    const again = await run([cut("42"), whole("42")], { agent: jsonAnswer });
    expect(again.output.content).toBe("42");
  });

  it("takes a whole value that is marked as cut only when no further part can follow", async () => {
    const first = '{"title":"The keeper of the li';
    for (const [replies, runtime] of [
      [[cut(first), cut('ght","items":["o'), cut(wholeValue)], {}],
      [[cut(first), whole(""), cut(wholeValue)], {}],
      [[cut(first), cut(wholeValue)], { maxTurns: 2 }],
      [[cut(first), cut(wholeValue)], { maxModelCalls: 3 }],
    ] as const) {
      const { output, requests } = await run(replies, { agent: jsonAnswer, runtime });
      expect(requests).toHaveLength(replies.length);
      expect(output).toMatchObject({ content: wholeValue, outputTruncation: LENGTH_CUT });
    }
    const list = await run([cut('[{"a":1},'), cut('{"b":2}'), whole("]")], { agent: jsonAnswer });
    expect(list.output.content).toBe('[{"a":1},{"b":2}]');
    const nested = [cut('{"a":'), cut('{"b":'), cut('{"c":2}')];
    expect((await run(nested)).output.content).toBe('{"a":{"b":{"c":2}');
  });

  it.each([
    ["JSON Lines cut between two lines", ['{"a":1}\n', '{"b":2}']],
    ["a list whose next part is one whole item", ['[{"a":1},', '{"b":2}', ',{"c":3}]']],
    ["text before a JSON value", ["The settings are:\n", '{"a":1}']],
    ["text that starts with a quote", ['"Come in," he said.\n', '"No."']],
  ])("keeps every part of %s", async (_what, parts) => {
    const { output, events } = await run([
      ...parts.slice(0, -1).map((part) => cut(part)),
      whole(parts.at(-1)!),
    ]);
    expect(output.content).toBe(parts.join(""));
    expect(kept(events)).toBe(parts.join(""));
  });
});

describe("a run that stops between two parts", () => {
  it("commits a transcript that only grows, so its request is answered again as a whole", async () => {
    const saved: Message[][] = [];
    const onTurnCommitted: OmegaRuntimeRunOptions["onTurnCommitted"] = ({ messages }) =>
      void saved.push([...messages]);
    await expect(
      run([lookCall(), cut("one "), new Error("connection lost")], { run: { onTurnCommitted } }),
    ).rejects.toThrow("connection lost");
    expect(saved).toHaveLength(1);
    expect(saved[0]!.at(-1)!.role).toBe("tool");
    const { output, conversation } = await run([whole("one two")], {
      history: saved[0]!.filter((message) => message.role !== "system"),
    });
    expect(output.content).toBe("one two");
    expect(conversation.at(-1)).toEqual(["assistant", "one two"]);
  });

  it("goes on after a tool call that waited between a cut reply and the answer", async () => {
    const saved: Message[][] = [];
    const { output } = await run([cut("Let me lo"), lookCall(), cut("one "), whole("two")], {
      run: { onTurnCommitted: ({ messages }) => void saved.push([...messages]) },
    });
    expect(output.content).toBe("one two");
    for (const [index, messages] of saved.entries())
      expect(output.messages.slice(0, messages.length), `commit ${index}`).toEqual(messages);
  });
});

describe("the provider wires", () => {
  const text = "The keeper lit the lamp.";
  const parts = [text.slice(0, 9), text.slice(9)];
  const ask = async (provider: ModelProvider, extra: Partial<OmegaRuntimeOptions> = {}) => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(look),
      maxTurns: 6,
      streaming: "off",
      ...extra,
    });
    return await runtime.run({ ...spec, model: provider.id }, { input: "Write it" });
  };

  it.each([false, true])(
    "joins an incomplete Responses reply (chaining: %s)",
    async (responsesChaining) => {
      const bodies: {
        input: { role?: string; content?: unknown }[];
        previous_response_id?: string;
      }[] = [];
      const provider = new StructuredResponsesProvider({
        id: "p",
        model: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "k",
        fetch: async (_url: unknown, init?: RequestInit) => {
          const index = bodies.push(JSON.parse(String(init?.body))) - 1;
          return Response.json({
            id: `resp_${index}`,
            object: "response",
            model: "m",
            status: index === 0 ? "incomplete" : "completed",
            ...(index === 0 ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
            output: [
              {
                type: "message",
                role: "assistant",
                content: [
                  {
                    type: "output_text",
                    text: parts[index],
                    ...(index === 1
                      ? {
                          annotations: [
                            {
                              type: "url_citation",
                              url: "https://example.test/lamp",
                              title: "Lamp",
                              start_index: 0,
                              end_index: 3,
                            },
                          ],
                        }
                      : {}),
                  },
                ],
              },
            ],
          });
        },
      } as never);
      const output = await ask(provider, { responsesChaining });
      expect(output.content).toBe(text);
      expect(output.outputTruncation).toBeUndefined();
      expect(output.citations?.[0]).toMatchObject({ start: 9, end: 12 });
      expect(bodies[1]!.previous_response_id).toBe(responsesChaining ? "resp_0" : undefined);
      expect(JSON.stringify(bodies[1]!.input)).toContain("Go on exactly where it stopped");
    },
  );

  it("joins an Anthropic max_tokens reply", async () => {
    let calls = 0;
    const output = await ask(
      new AnthropicMessagesProvider({
        id: "p",
        model: "claude-test",
        authMode: "apiKey",
        token: () => "k",
        fetch: async () => {
          const index = calls++;
          return Response.json({
            id: `msg_${index}`,
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: parts[index] }],
            stop_reason: index === 0 ? "max_tokens" : "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          });
        },
      } as never),
    );
    expect(output.content).toBe(text);
    expect(output.outputTruncation).toBeUndefined();
  });

  it("joins a Bedrock max_tokens reply", async () => {
    const credentials = {
      accessKeyId: "AKIDEXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    };
    const reply = (part: string, stopReason: string) => ({
      json: {
        output: { message: { role: "assistant", content: [{ text: part }] } },
        stopReason,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    });
    const fake = createBedrockConverseFake({
      credentials,
      replies: [reply(parts[0]!, "max_tokens"), reply(parts[1]!, "end_turn")],
    });
    const output = await ask(
      createBedrockProvider({
        model: "amazon.nova-pro-v1:0",
        readFile: async () => undefined,
        fetch: fake.fetch,
        env: {
          AWS_ACCESS_KEY_ID: credentials.accessKeyId,
          AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
          AWS_REGION: "us-east-1",
        },
      }),
    );
    expect(output.content).toBe(text);
    expect(output.outputTruncation).toBeUndefined();
  });
});
