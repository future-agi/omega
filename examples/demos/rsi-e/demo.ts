// RSI demo, part e: the agent writes and tests its own tool (the tool forge).
//
// A support agent must say whether an order is still inside the refund window. It has an order
// lookup tool, but no tool that does the date arithmetic, and its policy says not to do that math
// in its head. The demo shows, one plain line per step:
//   a. without the forge, the agent cannot answer the questions;
//   b. with the forge, the agent asks for the missing tool; a model writes the code and its tests,
//      and the forge runs the tests in a sandbox (node subprocesses) and shows pass or fail;
//   c. a broken copy of the accepted code is refused by the same tests;
//   d. the accepted tool is registered, and the same questions now pass;
//   e. what a person reviews (here a scripted reviewer): the forge_tool request before any code is written, and each call of
//      the new tool (its risk and the SHA-256 of its code) before it runs.
//
//   --live    a real model, through one of two shipped routes (see live-env.sh):
//               anthropic: Anthropic Messages at ANTHROPIC_BASE_URL, key from ANTHROPIC_API_KEY,
//                 model claude-sonnet-5-5;
//               openai-compatible: Chat Completions through gatewayModel(), which reads
//                 OMEGA_MODEL_BASE_URL, OMEGA_MODEL (the model id) and OMEGA_MODEL_API_KEY.
//             --provider=<route> picks one; without it, openai-compatible when OMEGA_MODEL_BASE_URL is set.
//             Saves every reply, in the route's wire format, to fixtures/live-run.json.
//   --replay  the replies captured by the last live run, from fixtures/live-run.json. No network.
//
// From the repository root: node --import tsx examples/demos/rsi-e/demo.ts --replay
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AnthropicMessagesProvider,
  LocalSandbox,
  RuntimeToolForge,
  createDiagnoseFromProvider,
  createIterativeCodegenFromProvider,
  gatewayModel,
  runAgent,
  type ForgedTest,
  type IterativeCodegenOutput,
  type IterativeCodegenPort,
  type JsonObject,
  type ModelProvider,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";
import {
  createReplayFetch,
  loadReplayFixture,
  type ReplayExchange,
  type ReplayFixture,
  type ReplayResponse,
  type SseEvent
} from "@omega/core/testing";

/** The model of the Anthropic route. The OpenAI-compatible route takes its model id from OMEGA_MODEL. */
export const ANTHROPIC_MODEL = "claude-sonnet-5-5";
export const MAX_MODEL_CALLS = 300;
export const TODAY = "2026-11-28";
const HERE = dirname(fileURLToPath(import.meta.url));
/** Where the live run saves, and the replay reads, the captured replies. */
export const FIXTURE_PATH = process.env.RSI_DEMO_E_FIXTURE ?? join(HERE, "fixtures", "live-run.json");
/** The origin replayed requests go to. Not loopback (a replay passes loopback through) and not a vendor's API. */
const REPLAY_ORIGIN = "https://model-gateway.demo.invalid";

/** The shop's orders. The lookup tool returns these; nothing here computes a refund date for the agent. */
export const ORDERS: Readonly<Record<string, { item: string; delivered: string }>> = {
  "A-1001": { item: "desk lamp", delivered: "2026-10-29" },
  "A-1002": { item: "office chair", delivered: "2026-10-27" },
  "A-1003": { item: "monitor arm", delivered: "2026-10-30" },
  "A-1005": { item: "keyboard", delivered: "2026-10-28" }
};
export const QUESTIONS = Object.keys(ORDERS);

export const POLICY =
  "Refund policy: a customer may ask for a refund until the end of the 30th calendar day after the delivery date " +
  "(delivery date + 30 days). If that day is a Saturday or a Sunday, the window ends on the following Monday instead.";

export const INSTRUCTIONS = [
  "You are a customer support agent for an online shop.",
  POLICY,
  "Use lookup_order to get an order's delivery date.",
  "Never do date arithmetic in your head: the last refund day must come from a tool that computed it.",
  "If no tool computes it and forge_tool is available, call forge_tool once to build a general refund-window tool " +
    "(inputs: the delivery date and today's date as YYYY-MM-DD; outputs: the last refund day and whether a refund is " +
    "still allowed), describe the full policy in its reason, then call the new tool.",
  "If no tool computes it and you cannot build one, do not guess.",
  "End your reply with exactly one line: RESULT <order id> <last refund day YYYY-MM-DD> ELIGIBLE, or " +
    "RESULT <order id> <last refund day YYYY-MM-DD> NOT_ELIGIBLE, or RESULT <order id> UNKNOWN."
].join("\n");

const question = (order: string) => `Today is ${TODAY}. Can the customer of order ${order} still get a refund?`;

/** The checker's own answer, used only to score the agent's RESULT line. The agent never sees it. */
export function expectedAnswer(order: string): { deadline: string; eligible: boolean } {
  const day = new Date(`${ORDERS[order]!.delivered}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 30);
  const weekday = day.getUTCDay();
  if (weekday === 6) day.setUTCDate(day.getUTCDate() + 2);
  if (weekday === 0) day.setUTCDate(day.getUTCDate() + 1);
  const deadline = day.toISOString().slice(0, 10);
  return { deadline, eligible: TODAY <= deadline };
}

/** Score one reply: its last RESULT line must name the right day and the right verdict. */
export function score(order: string, reply: string | readonly unknown[]): { pass: boolean; said: string } {
  const text = typeof reply === "string"
    ? reply
    : reply.map((part) => (part as { type?: string; text?: string }).type === "text" ? String((part as { text?: string }).text ?? "") : "").join("\n");
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("RESULT"));
  const said = lines.at(-1) ?? "(no RESULT line)";
  const want = expectedAnswer(order);
  const match = /^RESULT\s+(\S+)\s+(\d{4}-\d{2}-\d{2})\s+(ELIGIBLE|NOT_ELIGIBLE)\s*$/.exec(said);
  const pass = match !== null && match[1] === order && match[2] === want.deadline &&
    (match[3] === "ELIGIBLE") === want.eligible;
  return { pass, said };
}

const lookupOrder: ToolDefinition = {
  name: "lookup_order",
  description: "Look up an order by id. Returns the item and the delivery date (YYYY-MM-DD).",
  inputSchema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  annotations: { risk: "low", readOnly: true },
  execute: async (input) => {
    const id = String((input as JsonObject).order_id ?? "");
    const order = ORDERS[id];
    const found: JsonObject = order ? { order_id: id, item: order.item, delivered: order.delivered } : { ok: false, error: "no such order" };
    return found;
  }
};

// ---------------------------------------------------------------------------------------------
// The model route: live through the recording fetch, or replayed from the fixture.
// ---------------------------------------------------------------------------------------------

/** The two shipped routes the demo can use: Anthropic Messages, or an OpenAI-compatible Chat Completions endpoint. */
export type ProviderKind = "anthropic" | "openai-compatible";

interface Route {
  readonly kind: ProviderKind;
  readonly provider: ModelProvider;
  readonly model: string;
  calls(): number;
  finish(): void;
}

function countingFetch(inner: typeof fetch, counter: { n: number }): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    counter.n += 1;
    if (counter.n > MAX_MODEL_CALLS) throw new Error(`cost guard: more than ${MAX_MODEL_CALLS} model calls, stopping`);
    return inner(input, init);
  }) as typeof fetch;
}

function parseSse(text: string): SseEvent[] {
  const events: SseEvent[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length === 0) continue;
    const raw = data.join("\n");
    let parsed: unknown = raw;
    try { parsed = JSON.parse(raw); } catch { /* keep the string, such as [DONE] */ }
    events.push(event === undefined ? { data: parsed } : { event, data: parsed });
  }
  return events;
}

const toolNames = (body: Record<string, unknown>): string[] =>
  Array.isArray(body.tools)
    ? body.tools.map((tool) => {
      const entry = tool as { name?: unknown; function?: { name?: unknown } };
      return String(entry.name ?? entry.function?.name ?? "");
    })
    : [];

/**
 * Which live route to use: `--provider=anthropic` or `--provider=openai-compatible`; without the flag,
 * `openai-compatible` when OMEGA_MODEL_BASE_URL is set, else `anthropic`.
 */
export function liveProviderKind(argv: readonly string[] = process.argv, env: NodeJS.ProcessEnv = process.env): ProviderKind {
  const flag = argv.find((arg) => arg.startsWith("--provider="))?.slice("--provider=".length);
  if (flag === "anthropic" || flag === "openai-compatible") return flag;
  if (flag !== undefined) throw new Error(`--provider must be anthropic or openai-compatible, not "${flag}"`);
  return env.OMEGA_MODEL_BASE_URL ? "openai-compatible" : "anthropic";
}

/** The live route: every request and its full answer is kept, in order, as a replay fixture. */
function liveRoute(kind: ProviderKind): Route & { settle(): Promise<ReplayFixture> } {
  const exchanges: Promise<ReplayExchange>[] = [];
  const counter = { n: 0 };
  const recording = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const response = await fetch(input, init);
    const copy = response.clone();
    const recorded = (async () => {
      const text = await copy.text();
      const sse = (copy.headers.get("content-type") ?? "").includes("text/event-stream");
      let json: unknown;
      if (!sse) { try { json = JSON.parse(text); } catch { json = text; } }
      return {
        request: {
          method: init?.method ?? "POST",
          // Only the path is kept: the replay serves it from REPLAY_ORIGIN, and the live host is not recorded.
          url: `${REPLAY_ORIGIN}${url.pathname}`,
          expect: { model: String(body.model ?? ""), stream: body.stream === true, tools: toolNames(body) }
        },
        response: sse ? { status: copy.status, sse: parseSse(text) } : { status: copy.status, json }
      } satisfies ReplayExchange;
    })();
    // A body that fails to arrive is kept as an error exchange, never as an unhandled rejection.
    exchanges.push(recorded.catch((error: unknown) => ({
      request: { method: init?.method ?? "POST", url: `${REPLAY_ORIGIN}${url.pathname}` },
      response: { status: 599, json: { error: `recording failed: ${error instanceof Error ? error.message : String(error)}` } }
    })));
    return response;
  }) as typeof fetch;
  const fetchImpl = countingFetch(recording, counter);
  let provider: ModelProvider;
  let model: string;
  if (kind === "anthropic") {
    const baseUrl = process.env.ANTHROPIC_BASE_URL;
    if (!baseUrl) throw new Error("--live (anthropic) needs ANTHROPIC_BASE_URL in the environment (see live-env.sh)");
    if (!process.env.ANTHROPIC_API_KEY) throw new Error("--live (anthropic) needs ANTHROPIC_API_KEY in the environment (see live-env.sh)");
    model = ANTHROPIC_MODEL;
    provider = new AnthropicMessagesProvider({
      id: `anthropic:${model}`,
      model,
      baseUrl,
      authMode: "apiKey",
      token: () => process.env.ANTHROPIC_API_KEY ?? "",
      serverTools: false, // the same request in live and replay, whatever the base URL
      fetch: fetchImpl
    });
  } else {
    // The shipped gatewayModel() reads OMEGA_MODEL_BASE_URL, OMEGA_MODEL, OMEGA_MODEL_API_KEY and OMEGA_MODEL_PROVIDER_ID.
    if (!process.env.OMEGA_MODEL_BASE_URL) throw new Error("--live (openai-compatible) needs OMEGA_MODEL_BASE_URL in the environment (see live-env.sh)");
    if (!process.env.OMEGA_MODEL) throw new Error("--live (openai-compatible) needs OMEGA_MODEL (the model id) in the environment (see live-env.sh)");
    model = process.env.OMEGA_MODEL;
    provider = gatewayModel({ fetch: fetchImpl });
  }
  return {
    kind,
    provider,
    model,
    calls: () => counter.n,
    finish: () => undefined,
    settle: async () => ({
      description: `Captured from a --live run of examples/demos/rsi-e/demo.ts: ${kind}, model ${model}, ` +
        `${kind === "anthropic" ? "Anthropic Messages" : "OpenAI Chat Completions"} wire format.`,
      exchanges: (await Promise.all(exchanges)).map(forReplay)
    })
  };
}

// ---------------------------------------------------------------------------------------------
// What the fixture keeps: only what the replay needs. Reasoning text, provider metadata, response
// ids and costs are dropped; message content, tool calls, finish reasons and token counts stay.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const pick = (from: Json, keys: readonly string[]): Json => {
  const out: Json = {};
  for (const key of keys) if (from[key] !== undefined) out[key] = from[key];
  return out;
};
const TOKEN_KEYS = ["prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "output_tokens"] as const;
const tokens = (usage: unknown): Json | undefined => (isObject(usage) ? pick(usage, TOKEN_KEYS) : undefined);
const withUsage = (out: Json, usage: unknown): Json => {
  const kept = tokens(usage);
  return kept === undefined ? out : { ...out, usage: kept };
};

/** A Chat Completions message or stream delta: role, text and tool calls; no reasoning fields. */
function chatPart(part: unknown): Json {
  if (!isObject(part)) return {};
  const out = pick(part, ["role", "content", "refusal"]);
  if (Array.isArray(part.tool_calls)) {
    out.tool_calls = part.tool_calls.map((call) => {
      if (!isObject(call)) return call;
      const kept = pick(call, ["index", "id", "type"]);
      if (isObject(call.function)) kept.function = pick(call.function, ["name", "arguments"]);
      return kept;
    });
  }
  return out;
}
function chatBody(body: unknown): unknown {
  if (!isObject(body)) return body;
  if (body.error !== undefined) return { error: body.error };
  const out: Json = {};
  if (typeof body.object === "string") out.object = body.object;
  if (Array.isArray(body.choices)) {
    out.choices = body.choices.map((choice) => {
      if (!isObject(choice)) return choice;
      const kept = pick(choice, ["index", "finish_reason"]);
      if (choice.message !== undefined) kept.message = chatPart(choice.message);
      if (choice.delta !== undefined) kept.delta = chatPart(choice.delta);
      return kept;
    });
  }
  return withUsage(out, body.usage);
}

/** Anthropic Messages: content blocks other than thinking, stop reasons and token counts; no ids. */
const anthropicBlock = (block: unknown): unknown => {
  if (!isObject(block)) return block;
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "tool_use") return pick(block, ["type", "id", "name", "input"]);
  return { type: block.type };
};
function anthropicMessage(message: unknown): unknown {
  if (!isObject(message)) return message;
  const out = pick(message, ["type", "role", "stop_reason", "stop_sequence"]);
  if (Array.isArray(message.content)) {
    out.content = message.content.filter((block) => !(isObject(block) && /thinking/.test(String(block.type)))).map(anthropicBlock);
  }
  return withUsage(out, message.usage);
}
function anthropicEvent(data: unknown, thinking: Set<unknown>): unknown {
  if (!isObject(data)) return data;
  switch (data.type) {
    case "message_start": return { type: data.type, message: anthropicMessage(data.message) };
    case "content_block_start":
      if (isObject(data.content_block) && /thinking/.test(String(data.content_block.type))) { thinking.add(data.index); return undefined; }
      return { type: data.type, index: data.index, content_block: anthropicBlock(data.content_block) };
    case "content_block_delta":
    case "content_block_stop":
      return thinking.has(data.index) ? undefined : pick(data, ["type", "index", "delta"]);
    case "message_delta": return withUsage({ type: data.type, delta: isObject(data.delta) ? pick(data.delta, ["stop_reason", "stop_sequence"]) : data.delta }, data.usage);
    case "error": return pick(data, ["type", "error"]);
    default: return { type: data.type };
  }
}

/** One recorded exchange, reduced to what the replay needs. */
export function forReplay(exchange: ReplayExchange): ReplayExchange {
  const anthropic = new URL(exchange.request.url).pathname.endsWith("/v1/messages");
  const { response } = exchange;
  const kept: { -readonly [K in keyof ReplayResponse]: ReplayResponse[K] } = {};
  if (response.status !== undefined) kept.status = response.status;
  if (response.json !== undefined) kept.json = anthropic ? anthropicMessage(response.json) : chatBody(response.json);
  if (response.sse !== undefined) {
    const thinking = new Set<unknown>();
    kept.sse = response.sse.flatMap((event) => {
      const data = typeof event.data === "string" ? event.data : anthropic ? anthropicEvent(event.data, thinking) : chatBody(event.data);
      if (data === undefined) return [];
      return [event.event === undefined ? { data } : { event: event.event, data }];
    });
  }
  return { request: exchange.request, response: kept };
}

/** The replay route: the same provider code as the live run (read from the fixture's URLs), answered in order. */
function replayRoute(fixture: ReplayFixture): Route {
  const first = fixture.exchanges[0];
  if (!first) throw new Error("replay: the fixture holds no exchanges");
  const path = new URL(first.request.url).pathname;
  const model = first.request.expect?.model ?? "";
  const replay = createReplayFetch(fixture, {
    passthrough: (() => { throw new Error("replay: no loopback request is expected"); }) as typeof fetch
  });
  const counter = { n: 0 };
  const fetchImpl = countingFetch(replay.fetch, counter);
  let kind: ProviderKind;
  let provider: ModelProvider;
  if (path.endsWith("/v1/messages")) {
    kind = "anthropic";
    provider = new AnthropicMessagesProvider({
      id: `anthropic:${model}`, model, baseUrl: `${REPLAY_ORIGIN}${path.slice(0, -"/v1/messages".length)}`,
      authMode: "apiKey", token: () => "replay-has-no-key", serverTools: false, fetch: fetchImpl
    });
  } else if (path.endsWith("/chat/completions")) {
    kind = "openai-compatible";
    provider = gatewayModel({
      env: {}, model, baseUrl: `${REPLAY_ORIGIN}${path.slice(0, -"/chat/completions".length)}`,
      apiKey: "replay-has-no-key", fetch: fetchImpl
    });
  } else {
    throw new Error(`replay: unknown wire format for ${path}`);
  }
  return { kind, provider, model, calls: () => counter.n, finish: () => replay.assertDone() };
}

// ---------------------------------------------------------------------------------------------
// The story.
// ---------------------------------------------------------------------------------------------

export interface StepOutcome {
  readonly step: "a" | "b" | "c" | "d" | "e";
  readonly pass: boolean;
  readonly line: string;
}

export interface DemoResult {
  readonly steps: readonly StepOutcome[];
  readonly lines: readonly string[];
  readonly modelCalls: number;
  readonly toolName?: string | undefined;
  readonly baselinePassed: number;
  readonly afterPassed: number;
}

/** `{ "a": 1, "b": "x" }` as `a=1 b=x`, for one-line output; anything else as JSON. */
const compact = (value: unknown): string =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.entries(value).map(([key, entry]) => `${key}=${typeof entry === "string" ? entry : JSON.stringify(entry)}`).join(" ")
    : JSON.stringify(value);
const short = (text: string, max = 90) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** One mutation of the accepted code that its own tests should catch; the first that changes the code is used. */
const MUTATIONS: readonly { readonly label: string; readonly apply: (code: string) => string }[] = [
  { label: "29 days instead of 30", apply: (code) => code.replace(/\b30\b/, "29") },
  { label: "no weekend roll-over (Saturday)", apply: (code) => code.replace(/=== ?6\b/, "=== 99") },
  { label: "'<=' turned into '<'", apply: (code) => code.replace("<=", "<") },
  { label: "'>=' turned into '>'", apply: (code) => code.replace(">=", ">") }
];

export async function runDemo(
  mode: "live" | "replay",
  print: (line: string) => void = console.log,
  kind: ProviderKind = liveProviderKind()
): Promise<DemoResult> {
  const live = mode === "live" ? liveRoute(kind) : undefined;
  const route: Route = live ?? replayRoute(loadReplayFixture(FIXTURE_PATH));
  const { provider } = route;
  const lines: string[] = [];
  const steps: StepOutcome[] = [];
  const say = (line: string) => { lines.push(line); print(line); };
  const step = (id: StepOutcome["step"], pass: boolean, line: string) => {
    steps.push({ step: id, pass, line });
    say(`${id}. ${line} [${pass ? "PASS" : "FAIL"}]`);
  };
  const root = await mkdtemp(join(tmpdir(), "omega-rsi-demo-e-"));
  try {
    say("Omega tool forge demo: a support agent writes and tests its own tool");
    say(`mode: ${mode}; provider: ${route.kind}; model: ${route.model}; questions: ${QUESTIONS.length} refund-window questions; today: ${TODAY}`);
    const spec = { name: "Support agent", instructions: INSTRUCTIONS, model: provider.id, tools: [lookupOrder] };

    // a. Without the forge.
    let baselinePassed = 0;
    for (const order of QUESTIONS) {
      const run = await runAgent(spec, question(order), { providers: [provider], maxTurns: 6 });
      const scored = score(order, run.content);
      if (scored.pass) baselinePassed += 1;
      say(`   without the tool, ${order}: ${short(scored.said)} -> ${scored.pass ? "right" : "not answered right"}`);
    }
    step("a", baselinePassed < QUESTIONS.length,
      `without a refund-date tool: ${baselinePassed}/${QUESTIONS.length} answered right`);

    // b. With the forge: the agent asks for the tool; a model writes it and its tests; the forge runs them.
    const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
    const written: IterativeCodegenOutput[] = [];
    const modelWriter = createIterativeCodegenFromProvider(provider, {
      id: "tool-writer", name: "Tool writer", instructions: "Tool writer.", model: provider.id
    });
    const codegen: IterativeCodegenPort = {
      generate: async (gap, skills, failures) => {
        const out = await modelWriter.generate(gap, skills, failures);
        written.push(out);
        return out;
      }
    };
    const forge = new RuntimeToolForge({
      codegen,
      diagnose: createDiagnoseFromProvider(provider, {
        id: "tool-writer", name: "Tool writer", instructions: "Tool writer.", model: provider.id
      }),
      maxIterations: 3,
      sandbox,
      pureBodiesInSandbox: true, // the tests and every call run as node subprocesses, without this process's env
      forgedToolApproval: { mode: "always", reason: "Model-written code: a person approves each call." }
    });
    type Round = { round: number; verdict: string; tests: readonly ForgedTest[]; failedTests: readonly string[];
      code: string; sandboxResult: { ok: boolean; reason?: string }; diagnosis?: { explanation: string } };
    type Outcome = { adopted: boolean; reason?: string | undefined; result: unknown; capability: string; draft?: IterativeCodegenOutput | undefined };
    const outcomes: Outcome[] = [];
    const forgeCall = forge.forge.bind(forge);
    forge.forge = async (input) => {
      const before = written.length;
      const outcome = await forgeCall(input);
      // The writer's draft for this forge call (its code, tests and input schema), if it was asked.
      const draft = written.length > before ? written.at(-1) : undefined;
      outcomes.push({ adopted: outcome.adopted, reason: outcome.reason, result: outcome.result, capability: input.capability, draft });
      return outcome;
    };
    const passingRound = (outcome: Outcome | undefined): Round | undefined =>
      ((outcome?.result as { rounds?: Round[] } | undefined)?.rounds ?? []).find((round) => round.verdict === "pass");
    const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

    // e. What a person reviews. In this demo a scripted reviewer stands in for the person: it prints
    // what the approval request shows, checks the code hash against the code that passed its tests, and approves.
    const reviewed: string[] = [];
    const reviewer: ToolApprovalHandler = (request) => {
      if (request.toolName === "forge_tool") {
        reviewed.push(`forge_tool request: capability "${String(request.arguments.capability ?? "")}"`);
        say(`   review: the agent asks to build "${String(request.arguments.capability ?? "")}"; reason: ` +
          `${short(String(request.arguments.reason ?? ""), 120)} -> approved`);
      } else {
        const meta = (request.annotations?.metadata ?? {}) as { codeSha256?: string; forged?: boolean };
        if (meta.forged && !reviewed.some((entry) => entry.startsWith("call:"))) {
          const tested = passingRound([...outcomes].reverse().find((outcome) => outcome.adopted));
          const matches = tested !== undefined && meta.codeSha256 === sha256(tested.code);
          reviewed.push(`call: ${request.toolName}`);
          say(`   review: first call of forged tool ${request.toolName}, risk ${request.annotations?.risk}, ` +
            `code sha256 ${String(meta.codeSha256 ?? "?").slice(0, 12)}… ` +
            (matches ? `= the code that passed ${tested.tests.length} tests (${tested.code.split("\n").length} lines)` : "(no tested code matches)") +
            " -> approved");
          if (!matches) return { approved: false, reason: "The code hash does not match the tested code.", reviewerId: "demo-reviewer" };
        }
      }
      return { approved: true, reviewerId: "demo-reviewer" };
    };
    const forgeOptions = {
      providers: [provider],
      toolForgeEngine: forge,
      approvalRequired: (tool: ToolDefinition | undefined) =>
        tool?.name === "forge_tool" ? "New code needs review before it is written." : undefined,
      approveTool: reviewer,
      maxTurns: 10
    };
    const first = QUESTIONS[0]!;
    const forgedRun = await runAgent(spec, question(first), forgeOptions);
    const forgeCalls = forgedRun.toolResults.filter((call) => call.name === "forge_tool").length;
    let adoptedName: string | undefined;
    let adoptedRound: Round | undefined;
    for (const outcome of outcomes) {
      const rounds = ((outcome.result as { rounds?: Round[] }).rounds ?? []);
      for (const round of rounds) {
        const total = round.tests.length;
        const failed = round.failedTests.length;
        const check = round.sandboxResult.ok || failed > 0 ? "" : `; check: ${short(round.sandboxResult.reason ?? "", 80)}`;
        say(`   forge "${outcome.capability}" round ${round.round}: ${total} tests written, run in the sandbox: ` +
          `${total - failed} passed, ${failed} failed${check} -> ${round.verdict}`);
        if (round.diagnosis) say(`   diagnosis: ${short(round.diagnosis.explanation, 110)}`);
        if (round.verdict === "pass") adoptedRound = round;
      }
      if (outcome.adopted) adoptedName = forge.registeredTools().at(-1)?.name;
      else say(`   not adopted: ${short(outcome.reason ?? "", 110)}`);
    }
    const tool = adoptedName ? forge.getRegisteredTool(adoptedName) : undefined;
    step("b", tool !== undefined && adoptedRound !== undefined,
      `forge_tool called ${forgeCalls}x; tool ${adoptedName ?? "(none)"} ${tool ? "adopted" : "not adopted"}` +
      (adoptedRound ? ` after ${adoptedRound.round} round(s), ${adoptedRound.tests.length}/${adoptedRound.tests.length} own tests passed` : ""));
    if (adoptedRound) {
      for (const test of adoptedRound.tests) {
        say(`   own test "${short(test.name, 36)}": ${short(compact(test.input), 48)} -> ${short(compact(test.expected), 48)}`);
      }
    }

    // c. A broken draft is refused by its own tests.
    let refusedLine = "no accepted tool to break";
    let refused = false;
    const adoptedDraft = [...outcomes].reverse().find((outcome) => outcome.adopted)?.draft;
    const redo = async (code: string, capability: string) => {
      const again = new RuntimeToolForge({
        codegen: { generate: () => ({ ...adoptedDraft!, code, tests: adoptedRound!.tests }) },
        maxIterations: 1,
        sandbox,
        pureBodiesInSandbox: true
      });
      const outcome = await again.forge({ capability, reason: "the accepted draft, forged again", turn: 1 });
      return { outcome, round: ((outcome.result as { rounds?: Round[] }).rounds ?? [])[0] };
    };
    // The control: the accepted code with the same tests is adopted again, so a refusal below comes from the change.
    const control = adoptedRound && adoptedDraft ? await redo(adoptedRound.code, `${adoptedName}_control`) : undefined;
    if (control) say(`   control: the accepted code, forged again with its tests: ${control.outcome.adopted ? "adopted" : "refused"}`);
    if (adoptedRound && control?.outcome.adopted) {
      for (const mutation of MUTATIONS) {
        const broken = mutation.apply(adoptedRound.code);
        if (broken === adoptedRound.code) continue;
        const { outcome, round } = await redo(broken, `${adoptedName}_broken`);
        const failed = round?.failedTests ?? [];
        refused = !outcome.adopted && failed.length > 0;
        refusedLine = `broken draft (${mutation.label}): ${outcome.adopted ? "adopted" : "refused"}, ` +
          `${failed.length}/${round?.tests.length ?? 0} of its own tests failed` +
          (failed.length ? ` (${short(failed.join(", "), 70)})` : "");
        if (refused) break;
        say(`   ${refusedLine}; trying another mutation`);
      }
    }
    step("c", refused, refusedLine);

    // d. The accepted tool is registered; the same questions now pass.
    let afterPassed = 0;
    if (tool) {
      for (const order of QUESTIONS) {
        const run = await runAgent(spec, question(order), forgeOptions);
        const used = run.toolResults.filter((call) => call.name === adoptedName).length;
        const scored = score(order, run.content);
        const right = scored.pass && used > 0; // right, and from the tool
        if (right) afterPassed += 1;
        say(`   with ${adoptedName}, ${order}: ${short(scored.said)} (tool called ${used}x) -> ${right ? "right" : scored.pass ? "right, but not from the tool" : "wrong"}`);
      }
    }
    step("d", tool !== undefined && afterPassed === QUESTIONS.length && afterPassed > baselinePassed,
      `tool registered: ${forge.registeredTools().map((t) => t.name).join(", ") || "none"}; ` +
      `${afterPassed}/${QUESTIONS.length} questions right using it (was ${baselinePassed}/${QUESTIONS.length})`);

    // e. The review gates the run passed through.
    step("e", reviewed.some((entry) => entry.startsWith("forge_tool")) && reviewed.some((entry) => entry.startsWith("call:")),
      `review gate asked ${reviewed.length} kind(s) of request (${reviewed.join("; ")}); the scripted reviewer approved`);

    route.finish();
    if (live) {
      const fixture = await live.settle();
      mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
      writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
      say(`saved ${fixture.exchanges.length} model replies to fixtures/live-run.json`);
    }
    const passed = steps.filter((s) => s.pass).length;
    say(`steps passed: ${passed}/${steps.length}; model calls: ${route.calls()}`);
    return { steps, lines, modelCalls: route.calls(), toolName: adoptedName, baselinePassed, afterPassed };
  } catch (error) {
    // A stopped run (the cost guard, a refused request) still reports its count and keeps what it captured,
    // beside the replay fixture and not in its place.
    const reason = error instanceof Error ? error.message : String(error);
    if (live) {
      const fixture = await live.settle();
      const partial = FIXTURE_PATH.replace(/\.json$/, "") + ".stopped.json";
      mkdirSync(dirname(partial), { recursive: true });
      writeFileSync(partial, `${JSON.stringify(fixture, null, 2)}\n`);
      say(`run stopped: ${short(reason, 200)}; saved ${fixture.exchanges.length} replies to ${partial}`);
    } else {
      say(`run stopped: ${short(reason, 200)}`);
    }
    say(`model calls: ${route.calls()}`);
    throw error;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv.includes("--live") ? "live" : process.argv.includes("--replay") ? "replay" : undefined;
  if (!mode) {
    console.error("usage: node --import tsx examples/demos/rsi-e/demo.ts --live [--provider=anthropic|openai-compatible] | --replay");
    process.exit(2);
  }
  const result = await runDemo(mode);
  process.exit(result.steps.every((s) => s.pass) ? 0 : 1);
}
