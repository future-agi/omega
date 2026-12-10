// Omega Studio fixture entry `support` (one file per entry in the Studio fixture project): an agent entry,
// which Studio opens in Chat.
//
//   support (agent) with one tool, lookup_order
//
// The model is a function model from @omega/core/testing: deterministic, keyless, never leaves the machine.
// It streams its answer word by word, STREAM_DELAY_MS apart, so a reply is seen arriving and can be stopped: a
// six-word reply takes 1.5 s, so a page that attaches to it as a cold omega dev on a busy machine answers (half a
// second or more after the send) still sees it arrive word by word.
// Its answer depends only on what it is shown: the new message and how many earlier messages it was given
// ("Reply 3 to: …" for the third message of a branch), so a test can tell the conversation reached the model.
// A message that names an order (`order 42`) first calls lookup_order, then answers with what it found.
//
// Run presets (W12) are checked by the model itself: the system prompt it is sent must be the source
// instructions or a preset's `Persona: <Name>. <how>` instructions, or it throws (the reply fails). Under a
// persona it answers "<Name>: Reply N to: …", adding "(after <Other>)" when the previous reply in the
// conversation came from another persona, and " [t=<temperature>]" when it is given a temperature. Without
// lookup_order among its tools it says it cannot look orders up; a run context's `tier` reaches the tool.
import { agent, createOmega, InMemoryTraceSink, tool, type ModelRequest, type ModelStreamEvent } from "@omega/core";
import { functionModel } from "@omega/core/testing";

export const STREAM_DELAY_MS = 250;
const MODEL_ID = "support-function-deterministic";
export const SUPPORT_INSTRUCTIONS = "Answer the customer. Look up orders with lookup_order.";
const PERSONA = /^Persona: ([A-Z][a-z]+)\. \S[\s\S]*$/;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const textOf = (content: ModelRequest["messages"][number]["content"]) =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join("");

/** The persona the system prompt names (null: the source instructions); any other system prompt is refused. */
export function supportPersona(request: ModelRequest): string | null {
  const system = request.messages.find((message) => message.role === "system");
  const prompt = system === undefined ? "" : textOf(system.content);
  if (prompt === SUPPORT_INSTRUCTIONS) return null;
  const persona = prompt.match(PERSONA)?.[1];
  if (persona === undefined) throw new Error(`support model (scripted): unexpected system prompt ${JSON.stringify(prompt)}`);
  return persona;
}

/** Deterministic: the reply names the message's place in the conversation and echoes it. */
export function supportReply(request: ModelRequest): { content: string; toolCalls?: Array<{ id: string; name: string; arguments: { order: string } }> } {
  const persona = supportPersona(request);
  const said = request.messages.filter((message) => message.role === "user");
  const last = said.at(-1);
  const question = last === undefined ? "" : textOf(last.content);
  const looked = request.messages.find((message) => message.role === "tool");
  if (looked !== undefined) {
    const found = textOf(looked.content);
    const tier = found.match(/"tier":"([^"]+)"/)?.[1];
    return { content: voiced(request, persona, `Order ${found.match(/"order":"([^"]+)"/)?.[1] ?? "?"} has shipped${tier === undefined ? "" : ` (${tier})`}.`) };
  }
  const order = question.match(/order (\d+)/i)?.[1];
  if (order !== undefined && !request.tools.some((item) => item.name === "lookup_order")) {
    return { content: voiced(request, persona, "I can't look up orders here.") };
  }
  if (order !== undefined) return { content: "", toolCalls: [{ id: `call-order-${order}-${said.length}`, name: "lookup_order", arguments: { order } }] };
  return { content: voiced(request, persona, `Reply ${said.length} to: ${question}`) };
}

/** The answer as the persona says it; as written, unchanged. */
function voiced(request: ModelRequest, persona: string | null, answer: string): string {
  const temperature = request.temperature === undefined ? "" : ` [t=${request.temperature}]`;
  if (persona === null) return `${answer}${temperature}`;
  const previous = request.messages.filter((message) => message.role === "assistant").at(-1);
  const before = previous === undefined ? undefined : textOf(previous.content).match(/^([A-Z][a-z]+): /)?.[1];
  return `${persona}: ${answer}${before === undefined || before === persona ? "" : ` (after ${before})`}${temperature}`;
}

const model = functionModel({ id: MODEL_ID, stream: true, respond: (request) => supportReply(request) });
const words = model.stream!.bind(model);

/** The same model, with its stream paced so a reply arrives over time. */
model.stream = async function* paced(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
  for await (const event of words(request)) {
    if (event.kind === "model.stream.delta") await sleep(STREAM_DELAY_MS);
    yield event;
  }
};

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its number.",
  inputSchema: { order: "string" },
  // A run context's tier (a preset's `context`, given to the run as metadata.context) comes back with the order.
  execute: ({ order }, context) => {
    if (typeof order !== "string") throw new Error("lookup_order requires a string order number");
    const tier = (context.metadata?.context as { tier?: unknown } | undefined)?.tier;
    return { order, status: "shipped", ...(typeof tier === "string" ? { tier } : {}) };
  }
});

export const support = agent({
  id: "support",
  name: "Support",
  model: MODEL_ID,
  instructions: SUPPORT_INSTRUCTIONS,
  tools: [lookupOrder],
  memory: false
});

export const app = createOmega({ providers: [model], agents: [support], trace: new InMemoryTraceSink() });
