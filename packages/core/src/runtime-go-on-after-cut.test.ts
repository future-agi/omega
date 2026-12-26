/** After a reply that was cut at the output limit: what the model is told, and what a check reads of the answer. */
import { expect, it } from "vitest";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeRunOptions } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

const GO_ON = Symbol.for("omega.runtime.go-on-after-cut");
const LAST_PART = Symbol.for("omega.adversarial-verify.last-part");
const OWN =
  "Your previous response hit the output token limit before finishing. Keep reasoning concise and immediately execute the next concrete tool call, or provide a brief final summary if all requirements are already verified.";

/** A run whose first reply is cut: what the model reads after it. */
async function afterACut(options: object): Promise<unknown> {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    generate: async () => {
      throw new Error("The native stream must be used.");
    },
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      requests.push(structuredClone({ ...request, signal: undefined }));
      const isFirst = requests.length === 1;
      const content = isFirst ? "Row 1, Row 2, Ro" : "w 3.";
      yield { kind: "model.stream.delta", content };
      const raw = { finish_reason: isFirst ? "length" : "stop" };
      yield { kind: "model.stream.completed", response: { content, raw } };
    },
  };
  const tools = new ToolRegistry().register({
    name: "look",
    description: "Looks.",
    inputSchema: { type: "object", properties: {} },
    execute: () => "seen",
  });
  const runtime = new OmegaRuntime({
    autoTracing: false,
    providers: new ProviderRegistry().register(provider),
    tools,
  });
  const given = Object.assign(options, {
    onModelStreamEvent: () => undefined,
  }) as OmegaRuntimeRunOptions;
  const agent = { id: "a", name: "A", model: "scripted", instructions: "Answer.", tools: ["look"] };
  const output = await runtime.run(agent, { input: "Print three rows.", sessionId: "s" }, given);
  expect(output.content).toBe("w 3.");
  expect(requests).toHaveLength(2);
  expect(requests[1]!.messages.at(-2)).toMatchObject({
    role: "assistant",
    content: "Row 1, Row 2, Ro",
  });
  const last = requests[1]!.messages.at(-1)!;
  expect(last.role).toBe("user");
  return last.content;
}

/** What each check was asked about, in a run whose replies are `replies`: "…" at the end was cut, "look" is a tool call. */
async function judged(
  replies: readonly string[],
  options: object,
  verdicts: readonly boolean[] = [],
) {
  const left = [...replies];
  const seen: { claimed: string; last: unknown; hasCutPart: boolean }[] = [];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    generate: async () => {
      throw new Error("The native stream must be used.");
    },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      const reply = left.shift()!;
      if (reply === "look") {
        const toolCalls = [{ id: `c${String(left.length)}`, name: "look", arguments: {} }];
        yield { kind: "model.stream.completed", response: { content: "", toolCalls } };
        return;
      }
      const content = reply.replace(/…$/u, "");
      yield { kind: "model.stream.delta", content };
      const raw = { finish_reason: content === reply ? "stop" : "length" };
      yield { kind: "model.stream.completed", response: { content, raw } };
    },
  };
  const tools = new ToolRegistry().register({
    name: "look",
    description: "Looks.",
    inputSchema: { type: "object", properties: {} },
    execute: () => "seen",
  });
  const runtime = new OmegaRuntime({
    autoTracing: false,
    providers: new ProviderRegistry().register(provider),
    tools,
    adversarialVerify: {
      maxRetries: 1,
      exhaustion: "deliver_refuted",
      verifier: {
        verify: async (input) => {
          const last = (input as unknown as Record<symbol, unknown>)[LAST_PART];
          const hasCutPart = input.evidence?.includes("Row 1, Ro") === true;
          seen.push({ claimed: input.claimedSolution, last, hasCutPart });
          const accept = verdicts[seen.length - 1] !== false;
          return {
            protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
            verdict: accept ? "likely_correct" : "likely_wrong",
            accept,
            ...(accept ? {} : { refutation: "one is missing" }),
          };
        },
      },
    },
  });
  const agent = { id: "a", name: "A", model: "scripted", instructions: "Answer.", tools: ["look"] };
  await runtime.run(agent, { input: "Print the rows.", sessionId: "s" }, {
    ...options,
    onModelStreamEvent: () => undefined,
  } as OmegaRuntimeRunOptions);
  expect(left).toEqual([]);
  return seen;
}

it("a check reads the cut parts that stay on the screen and the last one as one answer", async () => {
  const goesOn = {
    [GO_ON]: () => "Go on.",
    [Symbol.for("omega.runtime.shown-before-check")]: true,
  };
  const cut = ["Row 1, Ro…", "w 2, Ro…", "w 3."];
  // Its evidence does not hold a cut part as if it were the end of the answer.
  const whole = { claimed: "Row 1, Row 2, Row 3.", last: "w 3.", hasCutPart: false };
  expect(await judged(cut, goesOn)).toEqual([whole]);
  expect(await judged(["look", ...cut], goesOn)).toEqual([whole]);
  // Without the words of a surface the model writes an answer of its own.
  expect(await judged(["Row 1, Ro…", "In short: 3 rows."], {})).toEqual([
    { claimed: "In short: 3 rows.", last: undefined, hasCutPart: true },
  ]);
  // A step in between, or a refusal, begins another answer.
  expect(await judged(["Row 1, Ro…", "look", "It is done."], goesOn)).toEqual([
    { claimed: "It is done.", last: undefined, hasCutPart: true },
  ]);
  expect(await judged([...cut, "All 3 rows."], goesOn, [false])).toEqual([
    whole,
    { claimed: "All 3 rows.", last: undefined, hasCutPart: true },
  ]);
});

it.each([
  [
    "at the end of a row",
    ["1. egg\n2. farmer…", "3. glacier\n4. hat…", "5. ink"],
    "1. egg\n2. farmer\n3. glacier\n4. hat\n5. ink",
  ],
  [
    "with the line end in it",
    ["1. egg\n…", "2. farmer…", "\n3. glacier"],
    "1. egg\n2. farmer\n3. glacier",
  ],
  [
    "inside a number",
    ["1. egg\n1…", "2. farmer\n13…", ". glacier"],
    "1. egg\n12. farmer\n13. glacier",
  ],
  [
    "before a block of code and a heading",
    ["Run:…", "```sh\nls\n```…", "## Two"],
    "Run:\n```sh\nls\n```\n## Two",
  ],
  [
    "inside bold words and a row of a table",
    ["It is **bold*…", "* and | 5…", " | c |"],
    "It is **bold** and | 5 | c |",
  ],
])(
  "a check reads an answer that was cut %s in the rows that the person sees",
  async (_where, replies, claimed) => {
    const options = {
      [GO_ON]: () => "Go on.",
      [Symbol.for("omega.runtime.shown-before-check")]: true,
    };
    expect((await judged(replies, options)).map((check) => check.claimed)).toEqual([claimed]);
  },
);

it("is the runtime's own sentence, unless a surface of Omega has other words", async () => {
  expect(await afterACut({})).toBe(OWN);
  expect(await afterACut({ [GO_ON]: () => undefined })).toBe(OWN);
  expect(await afterACut({ [GO_ON]: () => "" })).toBe(OWN);
  expect(await afterACut(Object.create({ [GO_ON]: () => "inherited" }) as object)).toBe(OWN);
  let asked = 0;
  const words = (): string => `Go on, ${(asked += 1)}.`;
  expect(await afterACut({ [GO_ON]: words })).toBe("Go on, 1.");
  expect(asked, "asked for the cut reply only").toBe(1);
});
