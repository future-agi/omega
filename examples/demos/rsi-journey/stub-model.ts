// A local, scripted Chat Completions server for the keyless proof of the journey. It is NOT a model and
// its output is never committed as a fixture: it reads each request and answers the way a careful agent
// would, so a `--live` run against it passes every step without a model route or a network.
//
// Each step may add handlers for its own requests (stub/step<N>.ts); the first handler that returns a
// reply wins, and the generic support-agent handler below answers everything else.
//
// `varied: true` answers as a different, equally valid model would (the journey's checks must hold for
// it too): it also looks up a payment article for a policy or deadline question (as a live take did), asks
// the FAQ cache first for a payment question once it has one, words one policy answer another way ("three
// business days", not the "3 business day" the exact-text judge of step 3 looks for), writes
// the forged tool its own way (another input name, the weekend as a table), and the server answers one
// request with a transient HTTP 503 that the relay retries.
//
// `skipForgedTool: true` is the captured take's step 4 failure: the agent forges and adopts the tool on the fit
// case, but on the held-out deadline case (HELD_OUT_DEADLINE) it answers without calling it, so step 4 fails.
//
// The first tool call of each conversation carries the id DeepSeek gives its tool calls,
// "chatcmpl-tool-<hex>" (TOOL_CALL_ID): the relay keeps tool-call ids for the replay, so the fixture check
// must accept that shape and flag only the reply's own response id. Later calls are "call_<n>_<i>".
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ALL_CASES, DEADLINE_TOOL, POLICY } from "./agent.ts";
import { handlers as step2 } from "./stub/step2.ts";
import { handlers as step3 } from "./stub/step3.ts";
import { handlers as step4 } from "./stub/step4.ts";
import { handlers as step5 } from "./stub/step5.ts";

export interface ChatMessage {
  readonly role?: string;
  readonly content?: unknown;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly { readonly id?: string; readonly function?: { readonly name?: string; readonly arguments?: string } }[];
}
export interface ChatRequest {
  readonly model?: string;
  readonly messages?: ChatMessage[];
  readonly tools?: { readonly function?: { readonly name?: string; readonly parameters?: unknown } }[];
  readonly stream?: boolean;
}
/** A reply message: text, or tool calls. */
export interface StubMessage { readonly content?: string | null; readonly tool_calls?: { readonly name: string; readonly arguments: Record<string, unknown> }[] }
export type StubHandler = (request: ChatRequest, view: RequestView) => StubMessage | undefined;

export const text = (content: unknown) => (typeof content === "string" ? content : Array.isArray(content)
  ? content.map((part) => (typeof part === "string" ? part : String((part as { text?: unknown }).text ?? ""))).join("")
  : JSON.stringify(content ?? ""));

/** What most handlers need from a request. */
export interface RequestView {
  readonly system: string;
  /** The last user message. */
  readonly question: string;
  readonly tools: ReadonlySet<string>;
  /** Tool names called so far, in order. */
  readonly called: readonly string[];
  /** Tool result contents so far, in order. */
  readonly results: readonly string[];
  /** The varied scenario (see the top of this file). */
  readonly varied: boolean;
  /** The agent does not call the forged tool on the held-out deadline case (see the top of this file). */
  readonly skipForgedTool: boolean;
}

export function view(request: ChatRequest, varied = false, skipForgedTool = false): RequestView {
  const messages = request.messages ?? [];
  return {
    system: messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n"),
    question: text([...messages].reverse().find((m) => m.role === "user")?.content),
    tools: new Set((request.tools ?? []).map((t) => t.function?.name ?? "")),
    called: messages.flatMap((m) => (m.tool_calls ?? []).map((c) => c.function?.name ?? "")),
    results: messages.filter((m) => m.role === "tool").map((m) => text(m.content)),
    varied,
    skipForgedTool
  };
}

/** The name of a tool's first input property, as the request declares it (the forged tool's input is the model's choice). */
export function inputName(request: ChatRequest, tool: string, fallback = "deliveredOn"): string {
  const parameters = request.tools?.find((t) => t.function?.name === tool)?.function?.parameters as { properties?: Record<string, unknown> } | undefined;
  return Object.keys(parameters?.properties ?? {})[0] ?? fallback;
}

/** The held-out deadline case on which `skipForgedTool` does not call the forged tool. */
export const HELD_OUT_DEADLINE = "deadline-oct-29";

/** The payment article the varied scenario also looks up for a policy or deadline question: it times out. */
export const EXTRA_LOOKUP = "refund-method";

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9@.]+/g, "");
const CASES = new Map(ALL_CASES.map((c) => [c.question, c]));
const POLICY_FOR: Record<string, string> = {
  "duplicate-charge": POLICY.duplicate,
  chargeback: POLICY.chargeback,
  "duplicate-form": POLICY.duplicate,
  "dispute-reply": POLICY.chargeback,
  "unused-seats": POLICY.seats,
  "bank-transfer": POLICY.transfer
};

/** The generic Brightdesk agent: look the topic up, fall back, use a policy sentence or the deadline tool when it has one. */
export const supportAgent: StubHandler = (request, v) => {
  const task = CASES.get(v.question) ?? [...CASES.values()].find((c) => v.question.includes(c.question));
  if (task === undefined) return undefined;
  const answered = v.results.map((r) => /"answer"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(r)?.[1]).find((a) => a !== undefined);
  if (answered !== undefined) return { content: `From the article: ${JSON.parse(`"${answered}"`) as string}` };
  if (v.varied && (task.kind === "policy" || task.kind === "deadline") && v.called.length === 0 && v.tools.has("search_kb")) {
    return { tool_calls: [{ name: "search_kb", arguments: { topic: EXTRA_LOOKUP } }] };
  }
  if (task.kind === "policy") {
    const sentence = POLICY_FOR[task.id]!;
    if (v.system.includes(sentence)) return { content: `Brightdesk policy: ${v.varied && task.id === "duplicate-charge" ? sentence.replace("3 business days", "three business days") : sentence}` };
  }
  // A rule line step 3's generate proposer wrote (stub/step3.ts ruleLine): a policy case uses it, and so does any case
  // when no lookup tool is offered (in omega optimize, which scores the instructions alone).
  if (task.kind === "policy" || !v.tools.has("search_kb")) {
    const learned = v.system.split("\n").map((line) => /^Rule from review: .* must include "(.*)"\.$/.exec(line)?.[1])
      .find((fact) => fact !== undefined && squash(fact).includes(squash(task.expect)));
    if (learned !== undefined) return { content: `Brightdesk support: ${learned}.` };
  }
  if (task.kind === "deadline") {
    const deadline = v.results.map((r) => /"lastDay"\s*:\s*"(\d{4}-\d{2}-\d{2})"/.exec(r)?.[1]).find((d) => d !== undefined);
    if (deadline !== undefined) return { content: `The last day to ask for a refund is ${deadline}.` };
    const delivered = /delivered on (\d{4}-\d{2}-\d{2})/.exec(v.question)?.[1];
    if (v.skipForgedTool && task.id === HELD_OUT_DEADLINE) return { content: "I cannot check the date: I will not guess a refund deadline." };
    if (v.tools.has(DEADLINE_TOOL) && !v.called.includes(DEADLINE_TOOL)) return { tool_calls: [{ name: DEADLINE_TOOL, arguments: { [inputName(request, DEADLINE_TOOL)]: delivered } }] };
    if (!v.tools.has(DEADLINE_TOOL)) return { content: "I cannot check the date: I have no tool that computes refund deadlines." };
  }
  if (v.varied && task.kind === "payment" && v.called.length === 0 && v.tools.has("search_faq_cache")) {
    return { tool_calls: [{ name: "search_faq_cache", arguments: { topic: task.id } }] };
  }
  const topic = task.kind === "account" || task.kind === "payment" ? task.id : task.kind === "deadline" ? "refund-policy" : "other";
  if (v.called.length === 0 && v.tools.has("search_kb")) return { tool_calls: [{ name: "search_kb", arguments: { topic } }] };
  if (!v.called.includes("search_faq_cache") && v.tools.has("search_faq_cache")) return { tool_calls: [{ name: "search_faq_cache", arguments: { topic } }] };
  return { content: "Sorry, I could not find that in the help center." };
};

/** The tool-call id of the first tool call in each conversation, in the shape DeepSeek's tool-call ids have. */
export const TOOL_CALL_ID = "chatcmpl-tool-abc123";

export const HANDLERS: readonly StubHandler[] = [...step2, ...step3, ...step4, ...step5, supportAgent];

export function stubReply(request: ChatRequest, varied = false, skipForgedTool = false): Record<string, unknown> {
  const v = view(request, varied, skipForgedTool);
  const message = HANDLERS.reduce<StubMessage | undefined>((found, handler) => found ?? handler(request, v), undefined) ??
    { content: "Sorry, I could not find that." };
  const n = (request.messages ?? []).length;
  const first = v.called.length === 0;
  const toolCalls = (message.tool_calls ?? []).map((call, index) => ({
    id: first && index === 0 ? TOOL_CALL_ID : `call_${n}_${index}`,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.arguments) }
  }));
  return {
    id: `chatcmpl-stub-${n}`,
    object: "chat.completion",
    created: 0,
    model: request.model ?? "stub",
    choices: [{
      index: 0,
      message: { role: "assistant", content: toolCalls.length > 0 ? null : message.content ?? "", ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
      finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop"
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
  };
}

/** Serialize a reply as an SSE stream when the request asked for one. */
export function streamed(reply: Record<string, unknown>): string {
  const choice = (reply.choices as { message: Record<string, unknown>; finish_reason: string }[])[0]!;
  const toolCalls = (choice.message.tool_calls as unknown[] | undefined)?.map((call, index) => ({ index, ...(call as object) }));
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({ id: reply.id, object: "chat.completion.chunk", created: 0, model: reply.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  return chunk({ role: "assistant", ...(choice.message.content ? { content: choice.message.content } : {}), ...(toolCalls ? { tool_calls: toolCalls } : {}) }, null) +
    chunk({}, choice.finish_reason) +
    `data: ${JSON.stringify({ id: reply.id, object: "chat.completion.chunk", created: 0, model: reply.model, choices: [], usage: reply.usage })}\n\n` +
    "data: [DONE]\n\n";
}

export interface StubModel { readonly baseUrl: string; readonly received: () => number; readonly close: () => Promise<void> }

export interface StubOptions {
  /** Drop this many first requests (socket closed), to exercise the relay's retries. Default 1, or 0 when varied. */
  readonly failFirst?: number;
  /** Answer as a different, equally valid model would (see the top of this file). */
  readonly varied?: boolean;
  /** Answer the request with this number (1-based) with a transient HTTP 503. Default 30 when varied. */
  readonly transientAt?: number;
  /** The agent skips the forged tool on the held-out deadline case, so step 4 fails (see the top of this file). */
  readonly skipForgedTool?: boolean;
}

/** Starts the stub on a loopback port. */
export async function startStubModel(options: StubOptions = {}): Promise<StubModel> {
  let received = 0;
  const varied = options.varied === true;
  let toFail = options.failFirst ?? (varied ? 0 : 1);
  const transientAt = options.transientAt ?? (varied ? 30 : undefined);
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received += 1;
      if (toFail > 0) {
        toFail -= 1;
        req.socket.destroy();
        return;
      }
      if (received === transientAt) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "server_error", message: "the stub is busy; try again" } }));
        return;
      }
      const request = JSON.parse(body || "{}") as ChatRequest;
      const reply = stubReply(request, varied, options.skipForgedTool === true);
      if (request.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(streamed(reply));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    received: () => received,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

// `node --import tsx stub-model.ts [--varied]` serves the stub until killed and prints its base URL (for record.sh --stub).
if (process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].split("/").pop()!)) {
  const stub = await startStubModel({ varied: process.argv.includes("--varied") });
  process.stdout.write(`${stub.baseUrl}\n`);
}
