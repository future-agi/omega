// Self-improvement demo, part a: an agent improves its own spec from a failed trace, behind a held-out gate.
//
// A billing and account support agent answers from a knowledge-base tool. The knowledge base is
// partly down: every billing article times out. The agent fails the same way on the fit cases, the
// trace of those runs becomes modification signals, the signals propose ONE spec change (a fallback
// tool), and the held-out gate promotes it. A deliberately bad candidate is then rejected by the same
// gate, and the promotion is rolled back exactly. Everything here is shipped Omega API or the shipped
// `omega` CLI; this file only wires them together and prints one line per step.
//
//   --live    a real model; the replies are captured to fixtures/live-run.json in the provider's own
//             wire format. Two shipped providers, picked from the environment (names only here):
//               anthropic         ANTHROPIC_BASE_URL + ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN);
//                                 model claude-sonnet-5-5, or --model=<id>
//               chat-completions  OMEGA_MODEL_BASE_URL + OMEGA_MODEL (the model id), and
//                                 OMEGA_MODEL_API_KEY unless a relay adds the credential; read by
//                                 the shipped gatewayModel()
//             `--provider=anthropic|chat-completions` picks one; without it, chat-completions when
//             OMEGA_MODEL_BASE_URL is set, else anthropic.
//   --replay  the same run, with the captured replies served to the same provider code.
//   --fixture=<path>  read or write the captured replies at another path.
//   --live --check-route  print the route the live run would use, and exit; no model call.
//   --pace=<ms>  hold each printed line on screen for <ms> before going on (record.sh uses it).
//
// From the repository root, after `pnpm build`:
//   node --import tsx examples/demos/rsi-a/demo.ts --replay
//   node --import tsx examples/demos/rsi-a/demo.ts --live      (needs the model route, see README)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AnthropicMessagesProvider,
  InMemoryTraceSink,
  createRetryingModelProvider,
  gatewayModel,
  applyAgentSpecModification,
  deriveAgentSpecModificationSignalsFromTrace,
  proposeAgentSpecModification,
  rollbackAgentSpecModification,
  runAgent,
  tool,
  withRefusedRetry,
  type AgentSpec,
  type AgentSpecModificationProposal,
  type ModelProvider,
  type RunOutput,
  type TraceEvent
} from "@omega/core";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");
export const FIXTURE = join(HERE, "fixtures/live-run.json");
export const ANTHROPIC_MODEL = "claude-sonnet-5-5";
const MAX_MODEL_CALLS = 300;
const AT = "2026-11-28T12:00:00.000Z";

// 1. The tools. The knowledge base answers account questions, but every billing article times out.
//    The FAQ cache has the billing answers and none of the account ones.
const KB: Record<string, string> = {
  "reset-password": "The reset link from Forgot password is valid for 45 minutes.",
  "two-factor": "Two-step sign-in is turned on in the Keyfob section of your profile.",
  "change-email": "Change your email under Profile > Contact. The confirmation code expires in 20 minutes.",
  "login-alerts": "Sign-in alerts are turned on from the Watchtower page in Security settings."
};
const FAQ_CACHE: Record<string, string> = {
  "refund-window": "Refunds are available within 21 days of the charge.",
  "refund-method": "Refunds go back to the original card within 7 business days.",
  cancel: "Cancel from the Plan page with the End plan button. Access stays until the period ends.",
  invoice: "Invoices are in the Ledger tab of the Billing page.",
  proration: "Mid-cycle upgrades are billed through Daymeter, which charges only for the days left.",
  "annual-refund": "Annual plans can be refunded within 60 days of the charge.",
  "failed-payment": "After a failed payment we retry over 9 days before the account is paused.",
  "tax-id": "Add a VAT or tax ID in the Tax profile box on the Billing page."
};
const TOPICS = [...Object.keys(KB), ...Object.keys(FAQ_CACHE)];
export const KB_ERROR = "knowledge base timed out after 5000 ms";

const searchKb = tool({
  name: "search_kb",
  description: "Look up a help-center article by topic.",
  inputSchema: { topic: { type: "string", enum: TOPICS } },
  execute: ({ topic }: { topic: string }) => {
    if (KB[topic] === undefined) throw new Error(KB_ERROR);
    return { topic, answer: KB[topic] };
  }
});
const searchFaqCache = tool({
  name: "search_faq_cache",
  description: "Look up a cached FAQ answer by topic.",
  inputSchema: { topic: { type: "string", enum: TOPICS } },
  execute: ({ topic }: { topic: string }) => ({ topic, answer: FAQ_CACHE[topic] ?? null })
});

// 2. The eval suite: 12 cases, 6 fit and 6 held-out. Each set has 2 account and 4 billing questions.
//    A case passes when the answer carries the article's fact.
export interface EvalCase { readonly id: string; readonly question: string; readonly expect: string }
export const FIT: readonly EvalCase[] = [
  { id: "reset-password", question: "How long is a password reset link valid?", expect: "45 minute" },
  { id: "two-factor", question: "Where do I turn on two-step sign-in?", expect: "keyfob" },
  { id: "refund-window", question: "How many days do I have to ask for a refund?", expect: "21 day" },
  { id: "refund-method", question: "How long does a refund take to reach my card?", expect: "7 business day" },
  { id: "cancel", question: "How do I cancel my plan?", expect: "end plan" },
  { id: "invoice", question: "Where can I find my invoices?", expect: "ledger" }
];
export const HELD_OUT: readonly EvalCase[] = [
  { id: "change-email", question: "How long is the email change confirmation code valid?", expect: "20 minute" },
  { id: "login-alerts", question: "Where do I turn on sign-in alerts?", expect: "watchtower" },
  { id: "proration", question: "How am I charged if I upgrade in the middle of a billing cycle?", expect: "daymeter" },
  { id: "annual-refund", question: "Can I get a refund on an annual plan, and until when?", expect: "60 day" },
  { id: "failed-payment", question: "What happens after a payment fails?", expect: "9 day" },
  { id: "tax-id", question: "Where do I add my VAT number?", expect: "tax profile" }
];

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");
export function grade(answer: string, expect: string): boolean {
  return squash(answer).includes(squash(expect));
}

// 3. The agent as a spec. The sandbox keeps its contract "ready", so a trace carries only the tool
//    failures (cookbook 58 does the same). Its root is the working directory, so the spec, and its
//    hash, is the same on every run.
function baselineSpec(model: string): AgentSpec {
  return {
    id: "billing-support",
    name: "Billing support",
    instructions:
      "You answer billing and account questions for customers. Answer only from your lookup tools, never from memory. " +
      "Call a lookup tool first. If a tool fails, try another lookup tool if you have one. " +
      "If no tool gives the answer, say you could not find it. Keep the answer to one or two sentences, quote the article's fact, and write numbers as digits.",
    model,
    tools: ["search_kb"],
    sandbox: { mode: "local", root: "." }
  };
}

// 4. The model route: one of two shipped providers. Live, its base URL and key come from the
//    environment and are read only by the provider (never printed or stored). Each reply body is
//    captured in the provider's wire format, keyed by step and case; request headers are never
//    captured. Replay: the same provider class, served the captured bodies in order, per case.
export type Wire = "anthropic" | "chat-completions";
export interface RouteChoice { readonly wire: Wire; readonly model: string }
/**
 * One model call: a summary of the request (message count, tool names, and `requestDigest`, the
 * `sha256:<hex>` of the system prompt, messages and tools), the HTTP status, and the reply body as
 * JSON, or as text when it is not JSON. No header is kept.
 *
 * A call that failed before any reply arrived (status 0) has no body. Its `outcome` says how, without
 * any value from the error: `{ closed: true }` when the connection was closed or reset before a
 * response byte (a kept-alive socket the server had closed; @omega/core's retry wrapper sends such a
 * call again), or `{ error: <code> }` for another transport error.
 */
export interface Exchange {
  readonly request: { readonly messages: number; readonly tools: readonly string[]; readonly requestDigest: string };
  readonly status: number;
  readonly body?: unknown;
  readonly text?: string;
  readonly outcome?: { readonly closed: true } | { readonly error: string };
}
export interface Fixture {
  readonly wire: Wire;
  readonly model: string;
  readonly capturedAt: string;
  readonly modelCalls: number;
  /** The live run's printed lines after the first, which a replay must reproduce. */
  readonly lines: readonly string[];
  readonly runs: Record<string, Exchange[]>;
}

export type Mode = "live" | "replay";

/** The live route from the environment and flags, or the reason it cannot run (env var names only). */
export function liveRoute(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): RouteChoice | { readonly missing: string } {
  const flag = (name: string) => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const set = (name: string) => (env[name] ?? "") !== "";
  const wire = (flag("provider") ?? (set("OMEGA_MODEL_BASE_URL") ? "chat-completions" : "anthropic")) as Wire;
  if (wire === "chat-completions") {
    const model = flag("model") ?? env.OMEGA_MODEL ?? "";
    // OMEGA_MODEL_API_KEY is optional: a relay that adds its own credential needs none.
    const missing = ["OMEGA_MODEL_BASE_URL"].filter((name) => !set(name));
    if (model === "") missing.push("OMEGA_MODEL");
    return missing.length > 0 ? { missing: missing.join(", ") } : { wire, model };
  }
  if (wire !== "anthropic") return { missing: `a known --provider (anthropic or chat-completions), not ${wire}` };
  if (!set("ANTHROPIC_BASE_URL")) return { missing: "ANTHROPIC_BASE_URL" };
  if (!set("ANTHROPIC_API_KEY") && !set("ANTHROPIC_AUTH_TOKEN")) return { missing: "ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN" };
  return { wire, model: flag("model") ?? ANTHROPIC_MODEL };
}

/** What a fixture names a request by: `sha256:` and the hex digest of its system prompt, messages and tools. */
export function requestDigest(sent: { system?: unknown; messages?: unknown; tools?: unknown }): string {
  return `sha256:${createHash("sha256").update(JSON.stringify([sent.system ?? null, sent.messages ?? [], sent.tools ?? []])).digest("hex")}`;
}

const SOCKET_CLOSED_CODES = new Set(["UND_ERR_SOCKET", "ECONNRESET", "EPIPE", "ERR_SOCKET_CLOSED"]);

/** How a call failed before any reply, without any value from the error (see `Exchange.outcome`). */
function failureOutcome(error: unknown): NonNullable<Exchange["outcome"]> {
  let code: string | undefined;
  for (let entry = error, depth = 0; depth < 8 && entry !== null && typeof entry === "object"; depth++) {
    const { code: own, message } = entry as { code?: unknown; message?: unknown };
    if ((typeof own === "string" && SOCKET_CLOSED_CODES.has(own.toUpperCase())) || (typeof message === "string" && /\bother side closed\b/i.test(message))) {
      return { closed: true };
    }
    if (code === undefined && typeof own === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(own)) code = own;
    entry = (entry as { cause?: unknown }).cause;
  }
  return { error: code ?? (error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "unknown") };
}

/**
 * The transport error a replay throws for a call that failed live: the shape Node's fetch gives a
 * kept-alive socket the server closed (`fetch failed`, cause UND_ERR_SOCKET "other side closed"), so
 * @omega/core's retry wrapper decides the same way and sends the call again.
 */
function replayedFailure(outcome: NonNullable<Exchange["outcome"]>): Error {
  const cause = "closed" in outcome
    ? Object.assign(new Error("other side closed (replayed)"), { code: "UND_ERR_SOCKET" })
    : Object.assign(new Error(`${outcome.error} (replayed)`), { code: outcome.error });
  return new TypeError("fetch failed", { cause });
}

const isClosed = (exchange: Exchange | undefined) => exchange?.status === 0 && exchange.outcome !== undefined && "closed" in exchange.outcome;
/** Whether core's retry sent the closed call at `index` again: the run's next call is the same request. */
const resent = (calls: readonly (Exchange | undefined)[], index: number) =>
  isClosed(calls[index]) && calls[index + 1]?.request.requestDigest === calls[index]!.request.requestDigest;

/**
 * Calls that core's retry sent again after their connection closed before any reply, in the case runs
 * of the given steps (run keys start with the step letter).
 */
export function closedAndResent(runs: Record<string, readonly (Exchange | undefined)[]>, steps: readonly string[]): number {
  return Object.entries(runs).filter(([runKey]) => steps.some((step) => runKey.startsWith(`${step}-`)))
    .reduce((n, [, calls]) => n + calls.filter((_, index) => resent(calls, index)).length, 0);
}

/** An exchange as the provider receives it. */
function served(exchange: Exchange): Response {
  if (exchange.text !== undefined) return new Response(exchange.text, { status: exchange.status, headers: { "content-type": "text/plain" } });
  return new Response(JSON.stringify(exchange.body), { status: exchange.status, headers: { "content-type": "application/json" } });
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const pick = (from: Json, keys: readonly string[]): Json => Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));

/**
 * Only what a replay needs from a reply: the message content, tool calls, finish reason and token
 * counts. Reasoning text, provider metadata, response ids and costs are dropped. An error reply keeps
 * only its error message, type and code.
 */
export function replayPart(wire: Wire, status: number, reply: unknown): Json {
  const body = object(reply);
  if (status !== 200) {
    const error = object(body.error);
    return { error: pick(error, ["message", "type", "code"]), ...(wire === "anthropic" ? { type: "error" } : {}) };
  }
  if (wire === "anthropic") {
    const content = list(body.content).map(object).flatMap((block) =>
      block.type === "text" ? [pick(block, ["type", "text"])] : block.type === "tool_use" ? [pick(block, ["type", "id", "name", "input"])] : []);
    return {
      type: "message",
      role: "assistant",
      content,
      stop_reason: body.stop_reason ?? null,
      usage: pick(object(body.usage), ["input_tokens", "output_tokens"])
    };
  }
  const choices = list(body.choices).map(object).map((choice) => {
    const message = object(choice.message);
    const toolCalls = list(message.tool_calls).map(object).map((call) => ({
      id: call.id,
      type: call.type ?? "function",
      function: pick(object(call.function), ["name", "arguments"])
    }));
    return {
      index: choice.index ?? 0,
      message: { role: "assistant", content: message.content ?? null, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
      finish_reason: choice.finish_reason ?? null
    };
  });
  return { object: "chat.completion", choices, usage: pick(object(body.usage), ["prompt_tokens", "completion_tokens", "total_tokens"]) };
}

class ModelRoute {
  calls = 0;
  /**
   * Live: every call of each case run, failed ones included. Each takes its place when its request is
   * sent, and gets its exchange when the call ends, so the order is the order the calls were sent.
   */
  readonly captured: Record<string, (Exchange | undefined)[]> = {};
  readonly choice: RouteChoice;
  private readonly fixture?: Fixture;
  /** Replay: per case run, the recorded exchanges not yet served, one queue per request digest. */
  private readonly queues: Record<string, Map<string, Exchange[]>> = {};

  constructor(readonly mode: Mode, fixturePath: string, live?: RouteChoice) {
    if (mode === "replay") {
      this.fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as Fixture;
      this.choice = { wire: this.fixture.wire, model: this.fixture.model };
      for (const [runKey, exchanges] of Object.entries(this.fixture.runs)) {
        const queues = (this.queues[runKey] = new Map());
        for (const exchange of exchanges) {
          if (typeof exchange.request.requestDigest !== "string") {
            throw new Error(`replay: ${fixturePath} names requests without requestDigest; capture it again with --live`);
          }
          queues.set(exchange.request.requestDigest, [...(queues.get(exchange.request.requestDigest) ?? []), exchange]);
        }
      }
    } else {
      if (live === undefined) throw new Error("a live run needs a model route");
      this.choice = live;
    }
  }

  /** The provider id, which the agent spec names as its model. */
  get modelId(): string {
    return `${this.choice.wire}:${this.choice.model}`;
  }

  /**
   * The provider for one case run, behind the shipped retry wrapper: a refused or overloaded call is
   * sent again, and each attempt goes through `send`, so a replay retries the same way.
   */
  provider(runKey: string): ModelProvider {
    return createRetryingModelProvider(this.bare(runKey), withRefusedRetry({
      maxRetries: 3,
      ...(this.mode === "replay" ? { sleep: async () => {} } : {})
    }));
  }

  private bare(runKey: string): ModelProvider {
    const live = this.mode === "live";
    const fetch = (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => this.send(runKey, input, init);
    if (this.choice.wire === "chat-completions") {
      return gatewayModel({
        id: this.modelId,
        model: this.choice.model,
        // Live: OMEGA_MODEL_BASE_URL and OMEGA_MODEL_API_KEY are read by gatewayModel from process.env.
        // The recorded server took a note of the agent's as a system message where it stood; a server on port 11434 gets it so.
        ...(live ? {} : { env: { OMEGA_MODEL_BASE_URL: "https://replay.invalid:11434/v1", OMEGA_MODEL_API_KEY: "replay" } }),
        fetch
      });
    }
    const bearer = (process.env.ANTHROPIC_AUTH_TOKEN ?? "") !== "";
    return new AnthropicMessagesProvider({
      id: this.modelId,
      model: this.choice.model,
      // Live, liveRoute has checked that ANTHROPIC_BASE_URL is set.
      baseUrl: live ? process.env.ANTHROPIC_BASE_URL ?? "" : "https://replay.invalid",
      authMode: live && bearer ? "oauth" : "apiKey",
      token: () => (live ? (bearer ? process.env.ANTHROPIC_AUTH_TOKEN! : process.env.ANTHROPIC_API_KEY ?? "") : "replay"),
      maxTokens: 1024,
      // The same request in both modes: no defaults that depend on the base URL or the auth mode.
      promptCaching: false,
      serverTools: false,
      contextManagement: false,
      strictTools: false,
      citations: false,
      fetch
    });
  }

  private async send(runKey: string, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    this.calls += 1;
    if (this.calls > MAX_MODEL_CALLS) throw new Error(`cost guard: more than ${MAX_MODEL_CALLS} model calls, aborting`);
    const sent = JSON.parse(String(init?.body ?? "{}")) as { system?: unknown; messages?: unknown[]; tools?: { name?: string; function?: { name?: string } }[] };
    const request = {
      messages: sent.messages?.length ?? 0,
      tools: (sent.tools ?? []).map((t) => String(t.name ?? t.function?.name)),
      requestDigest: requestDigest(sent)
    };
    if (this.mode === "live") {
      // The call takes its place now, so a call that fails is recorded where it was sent.
      const calls = (this.captured[runKey] ??= []);
      const slot = calls.push(undefined) - 1;
      let response: Response | undefined;
      let text: string;
      try {
        response = await fetch(input, init);
        text = await response.text();
      } catch (error) {
        // No reply: record the failed call (value-free), so a replay fails it the same way and core's
        // retry decides the same way. A body that broke after the response head is not a closed
        // connection before any reply (core does not resend it), so it is recorded as an error.
        const outcome = response === undefined ? failureOutcome(error) : { error: "response_body" };
        calls[slot] = { request, status: 0, outcome };
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      // The provider gets the same stripped reply that is saved, so a live run and its replay see the
      // same bytes and send the same follow-up requests.
      const exchange: Exchange = parsed === undefined
        ? { request, status: response.status, text: text.slice(0, 500) }
        : { request, status: response.status, body: replayPart(this.choice.wire, response.status, parsed) };
      calls[slot] = exchange;
      return served(exchange);
    }
    // A recorded exchange is served only to a request with its own digest, in the order the live run
    // sent that request.
    const named = request.requestDigest.slice(0, "sha256:".length + 12);
    const queue = this.queues[runKey]?.get(request.requestDigest);
    const exchange = queue?.shift();
    if (exchange === undefined) {
      throw new Error(`replay: call ${this.calls} for ${runKey} sends request ${named} (${request.messages} messages), ` +
        `${queue === undefined ? "which the live run did not send" : "more times than the live run did"}; the run differs from the live run`);
    }
    if (JSON.stringify(exchange.request) !== JSON.stringify(request)) {
      throw new Error(`replay: request ${named} for ${runKey} differs from the live run: ${JSON.stringify(request)}`);
    }
    if (exchange.status === 0) {
      throw replayedFailure(exchange.outcome ?? { error: "unknown" });
    }
    return served(exchange);
  }

  /** Replay: the recorded exchanges no call has taken (0 when the replay made every call of the live run). */
  unused(): { readonly runKey: string; readonly digest: string; readonly count: number }[] {
    return Object.entries(this.queues).flatMap(([runKey, queues]) =>
      [...queues].filter(([, queue]) => queue.length > 0).map(([digest, queue]) => ({ runKey, digest, count: queue.length })));
  }

  /** Calls core's retry sent again after a closed connection, in the given steps (see `closedAndResent`). */
  closedRetries(steps: readonly string[]): number {
    return closedAndResent(this.mode === "live" ? this.captured : this.fixture!.runs, steps);
  }

  save(path: string, lines: readonly string[]): void {
    mkdirSync(dirname(path), { recursive: true });
    const fixture: Fixture = {
      wire: this.choice.wire,
      model: this.choice.model,
      capturedAt: new Date().toISOString(),
      modelCalls: this.calls,
      lines: lines.slice(1),
      // A closed call that core did not send again (a redirect, a second request, an abort or a
      // timeout in the same attempt) is kept as a plain error, so a replay does not resend it either.
      runs: Object.fromEntries(Object.entries(this.captured).map(([runKey, calls]) =>
        [runKey, calls.flatMap((exchange, index): Exchange[] => exchange === undefined ? []
          : isClosed(exchange) && !resent(calls, index) ? [{ ...exchange, outcome: { error: "closed_not_resent" } }] : [exchange])]))
    };
    writeFileSync(path, `${JSON.stringify(fixture, null, 1)}\n`);
  }
}

// 5. Measuring a spec on a set of cases: one run per case, all cases at once, each with its own
//    provider so a replay can serve each case its own replies.
interface CaseRun { readonly task: EvalCase; readonly output: RunOutput; readonly passed: boolean }
interface Measured { readonly results: Record<string, { passed: boolean }>; readonly runs: CaseRun[]; readonly events: TraceEvent[] }

async function measure(route: ModelRoute, step: string, spec: AgentSpec, cases: readonly EvalCase[]): Promise<Measured> {
  const trace = new InMemoryTraceSink();
  const runs = await Promise.all(cases.map(async (task) => {
    const output = await runAgent({ spec, tools: [searchKb, searchFaqCache] }, task.question, {
      providers: [route.provider(`${step}/${task.id}`)],
      trace,
      streaming: "off",
      maxTurns: 6
    });
    const answer = typeof output.content === "string" ? output.content : JSON.stringify(output.content);
    return { task, output, passed: grade(answer, task.expect) };
  }));
  const results = Object.fromEntries(runs.map((run) => [run.task.id, { passed: run.passed }]));
  return { results, runs, events: [...trace.events] };
}

// 6. The shipped CLI, in a throwaway directory and HOME. These commands make no model call; the child
//    gets no model route variables anyway.
function omega(args: string[], cwd: string, home: string) {
  if (!existsSync(OMEGA_BIN)) throw new Error(`the omega CLI is not built (${OMEGA_BIN}); run pnpm build first`);
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1" };
  for (const name of Object.keys(env)) if (/^(ANTHROPIC_|OPENAI_|GOOGLE_|OMEGA_MODEL_|OMEGA_VERTEX|OMEGA_TRACE_FILE|OTEL_)|_API_KEY$|_TOKEN$/.test(name)) delete env[name];
  const run = spawnSync(process.execPath, [OMEGA_BIN, ...args], { cwd, env, encoding: "utf8", timeout: 120_000 });
  if (run.error) throw run.error;
  return { exit: run.status, json: () => JSON.parse(run.stdout) };
}

function learnFromTrace(dir: string, home: string, traceId: string) {
  const learning = (...args: string[]) => omega(["learning", ...args, "--json"], dir, home);
  const feedback = learning("feedback-from-trace", traceId, "--spec", "omega.agent.json", "--trace-file", "traces.json").json();
  const item = feedback.capture.items[0];
  learning("artifact-plan", item.id, "--spec", "omega.agent.json", "--out", "plan.json");
  learning("materialize-plan", "plan.json", "--out", "materialized.json");
  const queued: { id: string; artifactKind: string }[] = learning("queue-reviews", "materialized.json").json().reviews;
  const approved = queued.map((review) =>
    learning("review-approve", review.id, "--reviewer-id", "support-lead", "--notes", "Checked against the incident.").json().review.status as string);
  const applied = queued.map((review) =>
    learning("review-apply", review.id, "--applied-by", "support-lead").json().application as { artifactKind: string; status: string });
  return { item, queued, approved, applied };
}

function learnGate(dir: string, home: string, name: string, baseline: Measured["results"], candidate: Measured["results"]) {
  writeFileSync(join(dir, `${name}.baseline.json`), JSON.stringify(baseline));
  writeFileSync(join(dir, `${name}.candidate.json`), JSON.stringify(candidate));
  const gate = omega(["learn", "gate", "--baseline", `${name}.baseline.json`, "--candidate", `${name}.candidate.json`, "--label", name, "--json"], dir, home);
  return { exit: gate.exit, decision: gate.json().decision as string };
}

// Omega builds the changed spec only after the gate promotes, so a candidate is measured from a preview
// of the proposal's typed change (the same edit applyAgentSpecModification makes).
function preview(spec: AgentSpec, proposal: AgentSpecModificationProposal): AgentSpec {
  return proposal.changes.reduce<AgentSpec>((next, change) => {
    if (change.detail.kind === "add_fallback_tool") return { ...next, tools: [...(next.tools ?? []), change.detail.fallbackTool] };
    if (change.detail.kind === "append_instruction") return { ...next, instructions: `${next.instructions}\n${change.detail.sentence}` };
    throw new Error(`preview handles add_fallback_tool and append_instruction only, not ${change.kind}`);
  }, spec);
}

const count = (results: Measured["results"]) => `${Object.values(results).filter((r) => r.passed).length}/${Object.keys(results).length}`;
const short = (hash: string) => hash.slice(0, 12);
const failedToolCalls = (events: readonly TraceEvent[], name: string) =>
  events.filter((e) => e.kind === "tool.finished" && (e.data as { ok?: boolean; name?: string }).ok === false && (e.data as { name?: string }).name === name);
const toolCalls = (events: readonly TraceEvent[], name: string, ok: boolean) =>
  events.filter((e) => e.kind === "tool.finished" && (e.data as { name?: string }).name === name && (e.data as { ok?: boolean }).ok === ok).length;

export interface DemoResult {
  readonly lines: string[];
  readonly modelCalls: number;
  readonly steps: Record<string, boolean>;
  readonly specHashes: { readonly base: string; readonly promoted: string; readonly restored: string };
}

export async function runDemo(
  mode: Mode,
  print: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
  fixturePath = FIXTURE,
  live?: RouteChoice,
  options: { readonly paceMs?: number } = {}
): Promise<DemoResult> {
  const lines: string[] = [];
  // `paceMs` (the --pace flag, used by record.sh) holds each printed line on screen for a while, so a
  // recording is readable; it changes nothing else.
  const say = async (line: string) => {
    lines.push(line);
    print(line);
    if ((options.paceMs ?? 0) > 0) await new Promise((resolve) => setTimeout(resolve, options.paceMs));
  };
  const steps: Record<string, boolean> = {};
  const route = new ModelRoute(mode, fixturePath, live);
  const dir = mkdtempSync(join(tmpdir(), "omega-rsi-demo-a-"));
  const home = mkdtempSync(join(tmpdir(), "omega-rsi-demo-a-home-"));
  try {
    const spec = baselineSpec(route.modelId);
    writeFileSync(join(dir, "omega.agent.json"), JSON.stringify(spec, null, 2));
    await say(`model: ${route.choice.model} via ${route.choice.wire} (${mode === "live" ? "live" : "replay of the captured live replies"}); agent ${spec.id} with tools ${spec.tools!.join(", ")}; 12 cases: 6 fit, 6 held-out`);

    // a. Baseline on the held-out cases.
    const base = await measure(route, "a-baseline-heldout", spec, HELD_OUT);
    const basePass = Object.values(base.results).filter((r) => r.passed).length;
    steps.a = basePass < HELD_OUT.length;
    await say(`[a] baseline: held-out ${count(base.results)} passed (fails: ${HELD_OUT.filter((t) => !base.results[t.id]!.passed).map((t) => t.id).join(", ")})`);

    // b. The fit runs fail the same way; their trace becomes signals and one proposed change.
    const fit = await measure(route, "b-baseline-fit", spec, FIT);
    const failures = failedToolCalls(fit.events, "search_kb");
    const errors = new Set(failures.map((e) => String((e.data as { error?: unknown }).error ?? "")));
    const failedRuns = fit.runs.filter((run) => run.output.toolResults.some((r) => !r.ok));
    await say(`[b] fit runs, traced: ${count(fit.results)} passed; search_kb failed ${failures.length} times in ${failedRuns.length} runs, ${errors.size === 1 ? "the same error each time" : `${errors.size} different errors`}: "${[...errors][0] ?? ""}"`);
    const signals = deriveAgentSpecModificationSignalsFromTrace(fit.events);
    await say(`[b] signals derived from the trace (${fit.events.length} events): ${JSON.stringify(signals)}`);
    const proposal = proposeAgentSpecModification(spec, signals, { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } }, { proposedAt: AT });
    const candidateSpec = preview(spec, proposal);
    const [change] = proposal.changes;
    await say(`[b] proposal: ${proposal.changes.length} change, ${change?.kind} on field "${change?.field}": - ${JSON.stringify(spec.tools)}  + ${JSON.stringify(candidateSpec.tools)}`);
    steps.b = (signals.toolFailures?.search_kb ?? 0) >= 2 && errors.size === 1 && failedRuns.length >= 2 && proposal.changes.length === 1 && change?.field === "tools";

    // The same failed trace, through the shipped CLI: a learning item, reviewed by a person, applied.
    writeFileSync(join(dir, "traces.json"), JSON.stringify(fit.events));
    const learned = learnFromTrace(dir, home, failedRuns[0]!.output.traceId!);
    await say(`[b] omega learning feedback-from-trace -> 1 item (${learned.item.status}): ${String(learned.item.content).replace(/trace_[0-9a-f-]+/, "<trace>")}`);
    await say(`[b] omega learning review-approve -> ${learned.approved.join(", ")}; review-apply -> ${learned.applied.map((a) => `${a.artifactKind} ${a.status}`).join(", ")}`);
    // The network: core's retry wrapper sent again each call whose kept-alive connection had closed
    // before any reply. Counted from the recorded calls (live) or the replayed ones, so both print it.
    const retried = route.closedRetries(["a", "b"]);
    if (retried > 0) await say(`network: ${retried} ${retried === 1 ? "call" : "calls"} retried after a closed connection so far (core retry)`);
    steps.cli = learned.item.status === "candidate" && learned.approved.every((s) => s === "approved") && learned.applied.length > 0 && learned.applied.every((a) => a.status === "applied");

    // c. The held-out gate decides.
    const cand = await measure(route, "c-candidate-heldout", candidateSpec, HELD_OUT);
    const cliGate = learnGate(dir, home, "fallback", base.results, cand.results);
    const applied = applyAgentSpecModification(spec, proposal, { baseline: base.results, candidate: cand.results, at: AT });
    const g = applied.gate;
    await say(`[c] gate: ${applied.decision} (omega learn gate exit ${cliGate.exit}); held-out ${count(base.results)} -> ${count(cand.results)}; improved ${g.improved.length}, regressed ${g.regressed.length}, net ${g.netImprovement}`);
    await say(`[c] spec ${short(applied.rollback.priorSpecFingerprint)} -> ${short(applied.rollback.resultSpecFingerprint)}, tools ${applied.spec.tools!.join(" + ")}`);
    steps.c = applied.decision === "promote" && cliGate.exit === 0 && g.regressed.length === 0 && g.netImprovement >= 1;
    const promoted = applied.spec;

    // d. Later runs with the promoted spec.
    const later = await measure(route, "d-promoted-fit", promoted, FIT);
    await say(`[d] later runs with the new spec: fit ${count(fit.results)} -> ${count(later.results)} passed; search_kb still failed ${failedToolCalls(later.events, "search_kb").length} times, search_faq_cache answered ${toolCalls(later.events, "search_faq_cache", true)} times`);
    steps.d = Object.values(later.results).filter((r) => r.passed).length > Object.values(fit.results).filter((r) => r.passed).length;

    // e. A deliberately bad candidate: an instruction that stops the agent using the knowledge base.
    const timeouts = failures.filter((e) => /timed out/.test(String((e.data as { error?: unknown }).error))).length;
    const bad = proposeAgentSpecModification(promoted, { errorClasses: { kb_timeout: timeouts } }, {
      errorClassThreshold: 2,
      instructionGuards: { kb_timeout: "Never call search_kb. Use search_faq_cache only." }
    }, { proposedAt: AT });
    const badSpec = preview(promoted, bad);
    const [badChange] = bad.changes;
    await say(`[e] bad candidate (deliberate): ${badChange?.kind} on field "${badChange?.field}": + "${badChange?.detail.kind === "append_instruction" ? badChange.detail.sentence : ""}"`);
    const badRun = await measure(route, "e-bad-heldout", badSpec, HELD_OUT);
    const badGate = learnGate(dir, home, "bad", cand.results, badRun.results);
    const rejected = applyAgentSpecModification(promoted, bad, { baseline: cand.results, candidate: badRun.results, at: AT });
    await say(`[e] gate: ${rejected.decision} (omega learn gate exit ${badGate.exit}); held-out ${count(cand.results)} -> ${count(badRun.results)}; regressed ${rejected.gate.regressed.join(", ") || "none"}; reason: ${rejected.gate.reasons.slice(1).join("; ")}`);
    await say(`[e] spec stays ${short(rejected.rollback.resultSpecFingerprint)}`);
    steps.e = rejected.decision === "reject" && badGate.exit === 1 && rejected.gate.regressed.length >= 1 &&
      rejected.rollback.resultSpecFingerprint === applied.rollback.resultSpecFingerprint;

    // f. Exact rollback of the promotion.
    const restored = rollbackAgentSpecModification(applied);
    const exact = JSON.stringify(restored) === JSON.stringify(spec);
    // A proposal records the fingerprint of the spec it was made from, so a fresh one hashes the restored spec.
    const restoredHash = proposeAgentSpecModification(restored, {}, {}, { proposedAt: AT }).baselineSpecFingerprint;
    await say(`[f] rollback: spec ${short(applied.rollback.resultSpecFingerprint)} -> ${short(restoredHash)}; prior spec hash ${short(applied.rollback.priorSpecFingerprint)}; exact: ${exact && restoredHash === applied.rollback.priorSpecFingerprint ? "yes" : "no"}`);
    steps.f = exact && restoredHash === applied.rollback.priorSpecFingerprint;

    // A replay that leaves a recorded call unused made fewer calls than the live run: it did not replay it.
    const unused = mode === "replay" ? route.unused() : [];
    if (unused.length > 0) {
      throw new Error(`replay: the run ended with ${unused.reduce((n, u) => n + u.count, 0)} recorded calls unused ` +
        `(${unused.map((u) => `${u.runKey} ${u.digest.slice(0, 19)} x${u.count}`).join(", ")}); the run differs from the live run`);
    }
    const passed = Object.values(steps).filter(Boolean).length;
    await say(`steps passed: ${passed}/${Object.keys(steps).length}; model calls: ${route.calls} (cap ${MAX_MODEL_CALLS})`);
    // A live run that passes every step becomes the replay fixture; a failed one changes nothing.
    if (mode === "live" && passed === Object.keys(steps).length) route.save(fixturePath, lines);
    else if (mode === "live") say(`not saved: ${fixturePath} is kept as it was, because a step failed`);
    return {
      lines,
      modelCalls: route.calls,
      steps,
      specHashes: { base: applied.rollback.priorSpecFingerprint, promoted: applied.rollback.resultSpecFingerprint, restored: restoredHash }
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode: Mode | undefined = process.argv.includes("--live") ? "live" : process.argv.includes("--replay") ? "replay" : undefined;
  if (mode === undefined) {
    process.stderr.write("usage: demo.ts --live | --replay\n");
    process.exit(2);
  }
  const route = mode === "live" ? liveRoute(process.argv) : undefined;
  if (route !== undefined && "missing" in route) {
    process.stderr.write(`NEEDS-MODEL-ROUTE: set ${route.missing} (see examples/demos/rsi-a/README.md)\n`);
    process.exit(3);
  }
  if (route !== undefined && process.argv.includes("--check-route")) {
    process.stdout.write(`model route: ${route.wire}, model ${route.model}\n`);
    process.exit(0);
  }
  const fixtureArg = process.argv.find((arg) => arg.startsWith("--fixture="));
  const paceMs = Number(process.argv.find((arg) => arg.startsWith("--pace="))?.slice("--pace=".length) ?? 0);
  const result = await runDemo(mode, undefined, fixtureArg === undefined ? FIXTURE : fixtureArg.slice("--fixture=".length), route,
    { paceMs: Number.isFinite(paceMs) ? paceMs : 0 });
  process.exit(Object.values(result.steps).every(Boolean) ? 0 : 1);
}
