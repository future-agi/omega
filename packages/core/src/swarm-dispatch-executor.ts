/**
 * Remote society execution seam.
 *
 * A society member still runs through the core `workerExecutor` contract, but the work itself sits on a
 * swarm hub (`/swarm/v1` on `omega serve`). The hub owns the durable queue, the leases and the retries;
 * this module gives each member call one stable idempotency key, bounds how much work is in flight,
 * waits for the member's result on the hub's result stream, and answers the remote member's
 * `ask_member` / `delegate_to_member` calls with the planner's own runtime functions.
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json.js";
import {
  OMEGA_REMOTE_FAN_OUT_MAX_CONCURRENCY,
  resolveRemoteFanOutConcurrency,
} from "./fan-out-limits.js";
import { maskedEventErrorText } from "./known-value-error-text.js";
import { ownField } from "./own-fields.js";
import type { SocietyMemberAskReply } from "./society-member-ask.js";
import type { SocietyWorkerExecutorContext } from "./society-runtime.js";
import type { JsonObject } from "./types.js";

/** The work-item kind of one society member's subtask on the hub. */
export const SWARM_SUBTASK_KIND = "society.subtask" as const;
/** How often the hub runs a subtask at most. Only infra failures (a lost, expired or revoked worker) use the extra runs. */
export const SWARM_SUBTASK_MAX_ATTEMPTS = 3;
/** How often {@link createSwarmHubDispatchClient} reads the hub's result stream while it waits. */
export const SWARM_RESULT_POLL_MS = 200;

/** One `workerExecutor` call, as the society runtime makes it. */
export interface SwarmDispatchExecutorInput {
  readonly subtaskId: string;
  readonly objective: string;
  readonly assignee: string;
  readonly societyId: string;
  /** The tree node that owns the subtask. Defaults to `societyId`. */
  readonly nodeId?: string;
  readonly meshInbox: string;
  readonly context: SocietyWorkerExecutorContext;
  readonly signal?: AbortSignal;
}

/** One unit of remote work: what the executor hands the hub. */
export interface SwarmDispatchRequest {
  readonly kind: typeof SWARM_SUBTASK_KIND;
  readonly swarmId: string;
  readonly nodeId: string;
  /** The subtask id; a revision call (fix round, peer review, debate round) carries a suffix naming it. */
  readonly subtaskId: string;
  /** `${swarmId}/${nodeId}/${subtaskId}`: one hub effect per key. */
  readonly idempotencyKey: string;
  /** Worker labels the subtask needs. The default is the subtask's role: `{ role }`. */
  readonly requires: Readonly<Record<string, string>>;
  readonly maxAttempts: number;
  /** Digest of what the member is asked and what its dependencies answered. The hub runs a finished key again when it differs. */
  readonly work?: string;
  /** JSON-only member input: objective, subtask contract, peers, and the inbox with all that others hand over. */
  readonly payload: JsonObject;
  readonly signal?: AbortSignal;
}

/**
 * Part of the answer of a settled member, which the hub already holds: `answer` is its sequence in the hub's results. A
 * member's input names the answers it builds on instead of carrying them, so a part that joins thousands stays small.
 */
export interface SwarmAnswerSlice {
  readonly answer: number;
  readonly from: number;
  readonly to: number;
}

/** A text in a member's payload: whole, or its pieces in order. The worker reads the slices from the hub and joins all. */
export type SwarmMemberText = string | readonly (string | SwarmAnswerSlice)[];

/** The model tokens a remote member used, as its worker reported them. */
export interface SwarmMemberUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** A remote member's result. */
export interface SwarmDispatchResult {
  readonly artifact: string;
  readonly usage?: SwarmMemberUsage;
  /** The answer's sequence on the hub, when a later member's input may name it ({@link SwarmAnswerSlice}). */
  readonly sequence?: number;
}

/** The hub itself refused an item or its results; no member failed. {@link SwarmDispatchExecutorOptions.onRefused} hears it. */
export class SwarmHubRefusal extends Error {}

/** A remote member's `ask_member` (`ask`) or `delegate_to_member` (`delegate`) call, relayed by the hub. */
export interface SwarmMemberRelayRequest {
  readonly kind: "ask" | "delegate";
  readonly memberId: string;
  readonly question: string;
  readonly context?: string;
}

/** A member's ask as its worker posts it. The worker repeats it under the same `relayId` until it has the answer. */
export interface SwarmRelayAsk extends SwarmMemberRelayRequest {
  readonly relayId: string;
}

/** An open ask as the planner reads it from the hub. `taskId` is the asking member's idempotency key, from its lease. */
export interface SwarmMemberRelay extends SwarmRelayAsk {
  readonly taskId: string;
}

/** The planner's answer to an ask: the other member's reply, or why there is none. */
export type SwarmRelayAnswer =
  ({ readonly ok: true } & SocietyMemberAskReply) | { readonly ok: false; readonly error: string };

/** Answers a question that a member on a worker asked its society. */
export type SwarmMemberRelayHandler = (
  request: SwarmMemberRelayRequest,
) => Promise<SocietyMemberAskReply>;

/** What the executor needs from a hub. */
export interface SwarmDispatchHubClient {
  /** Adds the work item. The hub dedupes by `idempotencyKey`, so a repeat is not a second effect. */
  enqueue(request: SwarmDispatchRequest): unknown;
  /** Resolves with the member's result; rejects when the item failed for good or `signal` aborted. */
  waitForResult(
    request: Pick<
      SwarmDispatchRequest,
      "swarmId" | "nodeId" | "subtaskId" | "idempotencyKey" | "signal"
    >,
  ): Promise<SwarmDispatchResult | string>;
  /** The planner stopped waiting for this item: it must not start, and a worker already running it must stop. */
  cancel?(request: Pick<SwarmDispatchRequest, "swarmId" | "idempotencyKey">): unknown;
  /** Why members wait now: the model error a worker last handed one back with, until a worker's model answers. */
  modelAway?(): string | undefined;
  /** Routes the remote member's asks and delegations to `handler` until the returned function is called. */
  serveRelay?(idempotencyKey: string, handler: SwarmMemberRelayHandler): () => void;
  /** The hub carries asks between workers and this planner. Members are told, so none waits for an answer that cannot come. */
  readonly relaysOverHub?: boolean;
}

/** Settings of the executor that runs a society's members through a swarm hub. */
export interface SwarmDispatchExecutorOptions {
  /** Stable swarm id for the keys. Defaults to the runtime's society id. */
  readonly swarmId?: string;
  /**
   * Most subtasks in flight on the hub at once: the `remote` width profile (default 256). A larger value is
   * held at the hard maximum of 10,000; calls above the width wait for a free slot instead of failing.
   */
  readonly maxInFlight?: number;
  /** Worker labels for a subtask. Default: `{ role: <the subtask's role> }`. */
  readonly requires?: (input: SwarmDispatchExecutorInput) => Readonly<Record<string, string>>;
  /** Told what each finished member used, so the run's budget can count work done on other machines. */
  readonly onUsage?: (usage: SwarmMemberUsage) => void;
  /**
   * Told why the hub refused a subtask. Its other members' answers are paid for, so a run should end with them rather
   * than plan again: nothing it starts after this would fare better.
   */
  readonly onRefused?: (reason: string) => void;
  /** Aborting ends every call and cancels its item on the hub, as when the run's budget is spent. */
  readonly signal?: AbortSignal;
}

/** A FIFO gate: at most `limit` tasks run, the rest wait their turn. */
function createAdmission(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (run) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next !== undefined) next();
      else active -= 1;
    }
  };
}

/** One dispatched key and the callers that share its result. */
interface SharedCall {
  readonly result: Promise<string>;
  readonly stop: AbortController;
  waiting: number;
}

/** Waits for a shared call as one caller. The call itself is stopped only when its last caller has gone. */
function join(
  call: SharedCall,
  signal: AbortSignal | undefined,
  abandoned: () => void,
): Promise<string> {
  call.waiting += 1;
  if (signal === undefined) return call.result;
  return new Promise((resolve, reject) => {
    const leave = (): void => {
      reject(signal.reason);
      call.waiting -= 1;
      if (call.waiting > 0) return;
      abandoned();
      call.stop.abort(signal.reason);
    };
    if (signal.aborted) return leave();
    signal.addEventListener("abort", leave, { once: true });
    call.result.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
  });
}

/** The subtask id of this call: the first run keeps the plain id, a revision names its round. */
function effectIdOf(input: SwarmDispatchExecutorInput): string {
  const { fixRound, peerReview, debate } = input.context;
  if (fixRound !== undefined) return `${input.subtaskId}~fix`;
  if (peerReview !== undefined) return `${input.subtaskId}~review-${peerReview.round}`;
  if (debate !== undefined) return `${input.subtaskId}~debate-${debate.round}~${input.assignee}`;
  return input.subtaskId;
}

/** The id as a hub takes it: one line of at most 256 characters. Another one keeps its start and gets a hash of the whole. */
function hubIdOf(id: string): string {
  const line = id.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim();
  if (line === id && id.length <= 256) return id;
  return `${line.slice(0, 200)}~${createHash("sha256").update(id).digest("hex").slice(0, 16)}`;
}

/** A JSON copy: closures and the abort signal never reach the hub. */
function json(value: unknown): JsonObject[string] | undefined {
  return value === undefined
    ? undefined
    : (JSON.parse(JSON.stringify(value)) as JsonObject[string]);
}

/** An answer the hub holds, by its text without the space around it, which is how the runtime hands it to later members. */
type HeldAnswers = Map<string, { readonly answer: number; readonly offset: number }>;
/** A shorter answer travels as text: naming it would not be shorter. */
const MIN_SLICE_CHARS = 128;

function hold(answers: HeldAnswers, { artifact, sequence }: SwarmDispatchResult): void {
  const text = artifact.trim();
  if (sequence === undefined || text.length < MIN_SLICE_CHARS) return;
  answers.set(text, { answer: sequence, offset: artifact.indexOf(text) });
}

/**
 * `text` with the answers it contains named instead of repeated. The runtime hands over a long answer as its head and its
 * tail, so each is found on its own, and named only for the characters that are the same in the text and in the answer.
 */
function namingAnswers(
  text: string,
  handoffs: SocietyWorkerExecutorContext["dependencyHandoffs"],
  answers: HeldAnswers,
): SwarmMemberText {
  const pieces: (string | SwarmAnswerSlice)[] = [];
  let at = 0;
  for (const { artifact } of handoffs) {
    const handed = artifact?.trim() ?? "";
    const held = answers.get(handed);
    if (held === undefined) continue;
    const name = (start: number, from: number, to: number): void => {
      if (start > at) pieces.push(text.slice(at, start));
      pieces.push({ answer: held.answer, from: held.offset + from, to: held.offset + to });
      at = start + to - from;
    };
    const head = text.indexOf(handed.slice(0, MIN_SLICE_CHARS), at);
    if (head < 0) continue;
    let to = MIN_SLICE_CHARS;
    while (to < handed.length && handed[to] === text[head + to]) to += 1;
    name(head, 0, to);
    if (to === handed.length) continue;
    let from = handed.length - MIN_SLICE_CHARS;
    let tail = text.indexOf(handed.slice(from), at);
    if (tail < 0) continue;
    while (from > 0 && tail > at && handed[from - 1] === text[tail - 1]) {
      from -= 1;
      tail -= 1;
    }
    name(tail, from, handed.length);
  }
  if (pieces.length === 0) return text;
  return at < text.length ? [...pieces, text.slice(at)] : pieces;
}

/** What the member is told, each text once: the runtime puts handoffs, recall, adopted tools and a round's text in the inbox. */
function payloadOf(
  input: SwarmDispatchExecutorInput,
  answers: HeldAnswers,
  relaysOverHub: boolean,
): JsonObject {
  const c = input.context;
  const optional: Record<string, unknown> = {
    seats: c.seats,
    askMemberPeers: c.askMemberPeers,
    askMemberUnavailable: c.askMemberUnavailable,
    childHandoffContext: c.childHandoffContext,
  };
  const payload: JsonObject = {
    objective: input.objective,
    assignee: input.assignee,
    meshInbox: json(namingAnswers(input.meshInbox, c.dependencyHandoffs, answers)) ?? "",
    subtask: json(c.subtask) ?? null,
    relay: {
      ask: c.askMember !== undefined,
      delegate: c.delegateToMember !== undefined,
      ...(relaysOverHub ? { hub: true } : {}),
    },
  };
  for (const [key, value] of Object.entries(optional)) {
    const copy = json(value);
    if (copy !== undefined) payload[key] = copy;
  }
  return payload;
}

/** Who works, on which node and in which run is no part of it: a resumed run may seat another member. */
function workOf({ objective, context }: SwarmDispatchExecutorInput): string {
  const { role, successCriterion, dependsOn } = context.subtask;
  const handed = context.dependencyHandoffs.map(({ depId, artifact }) => [depId, artifact ?? null]);
  const work = [objective, role, successCriterion ?? null, [...dependsOn], handed];
  return createHash("sha256").update(canonicalJson(work)).digest("hex");
}

function relayHandlerOf(context: SocietyWorkerExecutorContext): SwarmMemberRelayHandler {
  return async ({ kind, memberId, question, context: extra }) => {
    const call = kind === "delegate" ? context.delegateToMember : context.askMember;
    if (call === undefined)
      throw new Error(
        `This member cannot use ${kind === "delegate" ? "delegate_to_member" : "ask_member"}.`,
      );
    return call(memberId, question, extra);
  };
}

const reasonOf = (error: unknown): string =>
  maskedEventErrorText(error instanceof Error ? error.message : String(error));

/**
 * Builds the `workerExecutor` of a society whose members run on swarm workers.
 *
 * Each call becomes one hub item, keyed `${swarmId}/${nodeId}/${subtaskId}`. A second call with the same key
 * shares the first call's result instead of enqueueing again; a key whose call failed may be tried again.
 * A caller that aborts stops waiting; when the last one does, the item is cancelled on the hub too.
 * The in-process fan-out ceiling (32) does not apply: this executor's width is the `remote` profile.
 */
export function createSwarmDispatchExecutor(
  hubClient: SwarmDispatchHubClient,
  options: SwarmDispatchExecutorOptions = {},
): (input: SwarmDispatchExecutorInput) => Promise<string> {
  const width =
    options.maxInFlight === undefined
      ? undefined
      : Math.min(options.maxInFlight, OMEGA_REMOTE_FAN_OUT_MAX_CONCURRENCY);
  const admit = createAdmission(resolveRemoteFanOutConcurrency(width, "swarm maxInFlight"));
  const calls = new Map<string, SharedCall>();
  const answers: HeldAnswers = new Map();

  return (input) => {
    const swarmId = options.swarmId ?? input.societyId;
    const nodeId = input.nodeId ?? input.societyId;
    const subtaskId = hubIdOf(effectIdOf(input));
    const idempotencyKey = `${swarmId}/${nodeId}/${subtaskId}`;
    const existing = calls.get(idempotencyKey);
    const abandoned = (): void => void calls.delete(idempotencyKey);
    if (existing !== undefined) return join(existing, input.signal, abandoned);
    if (input.signal?.aborted === true) return Promise.reject(input.signal.reason);
    const stop = new AbortController();
    const signal =
      options.signal === undefined ? stop.signal : AbortSignal.any([stop.signal, options.signal]);

    const request: SwarmDispatchRequest = {
      kind: SWARM_SUBTASK_KIND,
      swarmId,
      nodeId,
      subtaskId,
      idempotencyKey,
      requires: options.requires?.(input) ?? { role: input.context.subtask.role },
      maxAttempts: SWARM_SUBTASK_MAX_ATTEMPTS - 1, // the queue counts the runs after the first
      work: workOf(input),
      payload: payloadOf(input, answers, hubClient.relaysOverHub === true),
      signal,
    };
    const result = admit(async () => {
      signal.throwIfAborted();
      const { askMember, delegateToMember } = input.context;
      const stopRelay =
        askMember === undefined && delegateToMember === undefined
          ? undefined
          : hubClient.serveRelay?.(idempotencyKey, relayHandlerOf(input.context));
      let queued = false;
      try {
        await hubClient.enqueue(request);
        queued = true;
        const result = await hubClient.waitForResult(request);
        if (typeof result === "string") return result;
        if (result.usage !== undefined) options.onUsage?.(result.usage);
        hold(answers, result);
        return result.artifact;
      } catch (error) {
        if (signal.aborted) await cancelOnHub(hubClient, request);
        else if (!queued || error instanceof SwarmHubRefusal)
          options.onRefused?.(`the swarm hub refused ${subtaskId}: ${reasonOf(error)}`);
        throw error;
      } finally {
        stopRelay?.();
      }
    });
    const call: SharedCall = { result, stop, waiting: 0 };
    calls.set(idempotencyKey, call);
    result.catch(() => {
      if (calls.get(idempotencyKey) === call) calls.delete(idempotencyKey);
    });
    return join(call, input.signal, abandoned);
  };
}

/** The caller's own abort is what it hears; a hub that cannot be reached now ends the item with its lease. */
async function cancelOnHub(
  hub: SwarmDispatchHubClient,
  request: SwarmDispatchRequest,
): Promise<void> {
  try {
    await hub.cancel?.(request);
  } catch {
    // Nothing more this planner can do.
  }
}

/** One entry of the hub's result stream (`GET /swarm/v1/swarms/{id}/results`). */
export interface SwarmHubResult {
  readonly sequence: number;
  /** The item's idempotency key. */
  readonly taskId: string;
  readonly status: "done" | "failed" | "dead";
  readonly result?: JsonObject;
  readonly error?: string;
}

/**
 * The part of a swarm hub the dispatch client uses: a hub in this process (`createSwarmHub`), or one reached over HTTP,
 * whose answers are promises.
 */
export interface SwarmHubPort {
  enqueue(input: {
    readonly swarmId: string;
    readonly nodeId: string;
    readonly subtaskId: string;
    readonly kind: string;
    readonly payload: JsonObject;
    readonly labels?: Readonly<Record<string, string>>;
    readonly maxAttempts?: number;
    readonly work?: string;
    /** Aborted when the planner stops waiting for the item. */
    readonly signal?: AbortSignal;
  }): unknown;
  /** Settled items after `after` in sequence order, all or the first of them. A rejection fails every waiting member. */
  results(
    swarmId: string,
    after?: number,
  ): readonly SwarmHubResult[] | Promise<readonly SwarmHubResult[]>;
  /** End the queued or running item with this idempotency key; a settled one is left as it is. */
  cancel?(swarmId: string, idempotencyKey: string): unknown;
  /** The asks of members on workers that have no answer yet. Read while a member that may ask is out. */
  relays?(swarmId: string): readonly SwarmMemberRelay[] | Promise<readonly SwarmMemberRelay[]>;
  /** Hands the hub the answer to one ask. An ask that is gone is not an error: its member stopped waiting. */
  answerRelay?(
    swarmId: string,
    relay: Pick<SwarmMemberRelay, "taskId" | "relayId">,
    answer: SwarmRelayAnswer,
  ): unknown;
}

/** A dispatch client on a hub, plus the entry point the hub uses to deliver a remote member's ask. */
export interface SwarmHubDispatchClient extends SwarmDispatchHubClient {
  relay(idempotencyKey: string, request: SwarmMemberRelayRequest): Promise<SocietyMemberAskReply>;
}

interface SwarmReader {
  cursor: number;
  /** A read is running or due. */
  following: boolean;
  /** The next read starts from the first result again. */
  rewind: boolean;
  /** Keys this client enqueued that have not settled yet. */
  readonly open: Set<string>;
  /** Settled before anyone waited: kept until the wait starts. */
  readonly early: Map<string, SwarmHubResult>;
  readonly waiters: Map<string, (entry: SwarmHubResult) => void>;
}

/** A running member whose asks this client answers. */
interface ServedMember {
  readonly handler: SwarmMemberRelayHandler;
  /** Set when the member is enqueued: from then on its asks are read from this swarm. */
  swarmId?: string;
  /** Each ask runs once; its answer is kept while the member runs, as the hub may lose one and list the ask again. */
  readonly asks: Map<string, { readonly answer: Promise<SwarmRelayAnswer>; sending: boolean }>;
}

/** The sequence of an entry that stands for a results stream the hub refused to send. */
const UNREADABLE = -1;

function settle(entry: SwarmHubResult): SwarmDispatchResult {
  if (entry.sequence === UNREADABLE)
    throw new SwarmHubRefusal(maskedEventErrorText(entry.error ?? ""));
  if (entry.status !== "done")
    throw new Error(
      `The swarm subtask ${entry.status}: ${maskedEventErrorText(entry.error ?? "no reason given")}.`,
    );
  const result = entry.result ?? {};
  const artifact = [result["artifact"], result["text"]].find((value) => typeof value === "string");
  const usage = usageOf(result["usage"]);
  return {
    artifact: typeof artifact === "string" ? artifact : JSON.stringify(result),
    ...(usage === undefined ? {} : { usage }),
    ...(artifact === result["artifact"] && artifact !== undefined
      ? { sequence: entry.sequence }
      : {}),
  };
}

function usageOf(value: unknown): SwarmMemberUsage | undefined {
  const count = (tokens: unknown): number =>
    Number.isSafeInteger(tokens) && (tokens as number) > 0 ? (tokens as number) : 0;
  if (value === null || typeof value !== "object") return undefined;
  const { inputTokens, outputTokens } = value as Partial<SwarmMemberUsage>;
  return { inputTokens: count(inputTokens), outputTokens: count(outputTokens) };
}

/**
 * Adapts a hub to {@link SwarmDispatchHubClient}. One reader per swarm follows the result stream with a
 * cursor while anyone waits, so N waiting members cost one stream read per poll, not N.
 */
export function createSwarmHubDispatchClient(
  hub: SwarmHubPort,
  options: { readonly pollMs?: number } = {},
): SwarmHubDispatchClient {
  const pollMs = options.pollMs ?? SWARM_RESULT_POLL_MS;
  const served = new Map<string, ServedMember>();
  const relaying = new Set<string>();
  const readers = new Map<string, SwarmReader>();
  const readerOf = (swarmId: string): SwarmReader => {
    let reader = readers.get(swarmId);
    if (reader === undefined) {
      reader = {
        cursor: -1,
        following: false,
        rewind: false,
        open: new Set(),
        early: new Map(),
        waiters: new Map(),
      };
      readers.set(swarmId, reader);
    }
    return reader;
  };

  const read = async (swarmId: string, reader: SwarmReader): Promise<void> => {
    reader.following = true;
    if (reader.rewind) reader.cursor = -1;
    reader.rewind = false;
    let entries: readonly SwarmHubResult[];
    try {
      entries = await hub.results(swarmId, reader.cursor);
    } catch (error) {
      reader.following = false;
      const failed = {
        sequence: UNREADABLE,
        taskId: "",
        status: "failed" as const,
        error: String(error),
      };
      for (const [key, deliver] of reader.waiters) deliver({ ...failed, taskId: key });
      return;
    }
    for (const entry of entries) {
      reader.cursor = Math.max(reader.cursor, entry.sequence);
      if (!reader.open.delete(entry.taskId)) continue;
      const deliver = reader.waiters.get(entry.taskId);
      if (deliver === undefined) reader.early.set(entry.taskId, entry);
      else deliver(entry);
    }
    reader.following = reader.waiters.size > 0;
    // Results came: more may be waiting on the hub's next page.
    const pause = entries.length > 0 ? 0 : pollMs;
    if (reader.following) setTimeout(() => void read(swarmId, reader), pause);
  };

  const answerRelay = async (swarmId: string, relay: SwarmMemberRelay): Promise<void> => {
    const member = served.get(relay.taskId);
    if (member === undefined) return; // another planner's member, or one that has settled
    let ask = member.asks.get(relay.relayId);
    if (ask === undefined) {
      const answer = member.handler(relay).then(
        ({ memberId, reply }): SwarmRelayAnswer => ({ ok: true, memberId, reply }),
        (error: unknown): SwarmRelayAnswer => ({ ok: false, error: reasonOf(error) }),
      );
      ask = { answer, sending: false };
      member.asks.set(relay.relayId, ask);
    }
    if (ask.sending) return;
    ask.sending = true;
    try {
      await hub.answerRelay?.(swarmId, relay, await ask.answer);
    } catch {
      // The hub still lists the ask, so the next read sends the answer again.
    } finally {
      ask.sending = false;
    }
  };

  /** Reads the swarm's open asks while a member that may ask is out: one read per poll for all of them. */
  const followRelays = async (swarmId: string): Promise<void> => {
    if (hub.relays === undefined || relaying.has(swarmId)) return;
    relaying.add(swarmId);
    let pause = pollMs;
    while ([...served.values()].some((member) => member.swarmId === swarmId)) {
      try {
        for (const relay of await hub.relays(swarmId)) void answerRelay(swarmId, relay);
        pause = pollMs;
      } catch {
        pause = Math.min(2 * pause, SWARM_RELAY_RETRY_MS);
      }
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
    relaying.delete(swarmId);
  };

  return {
    relaysOverHub: hub.relays !== undefined && hub.answerRelay !== undefined,

    async enqueue(request) {
      const reader = readerOf(request.swarmId);
      // Open before the hub has it: a member may settle, and be read, before the hub's answer to this call is back.
      reader.early.delete(request.idempotencyKey);
      reader.open.add(request.idempotencyKey);
      const member = served.get(request.idempotencyKey);
      if (member !== undefined) {
        member.swarmId = request.swarmId;
        void followRelays(request.swarmId);
      }
      let queued: unknown;
      try {
        queued = await hub.enqueue({
          swarmId: request.swarmId,
          nodeId: request.nodeId,
          subtaskId: request.subtaskId,
          kind: request.kind,
          payload: request.payload,
          labels: request.requires,
          maxAttempts: request.maxAttempts,
          ...(request.work === undefined ? {} : { work: request.work }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
      } catch (error) {
        reader.open.delete(request.idempotencyKey);
        throw error;
      }
      // A repeat of a key that already settled: its result may sit behind the cursor, so read from the start once.
      const { deduped, item } = (queued ?? {}) as { deduped?: boolean; item?: { state?: string } };
      if (deduped === true && ["done", "failed", "dead"].includes(item?.state ?? ""))
        reader.rewind = true;
      return queued;
    },

    waitForResult({ swarmId, idempotencyKey, signal }) {
      const reader = readerOf(swarmId);
      const early = reader.early.get(idempotencyKey);
      if (early !== undefined) {
        reader.early.delete(idempotencyKey);
        return Promise.resolve().then(() => settle(early));
      }
      return new Promise<SwarmDispatchResult>((resolve, reject) => {
        const onAbort = (): void => {
          reader.waiters.delete(idempotencyKey);
          reader.open.delete(idempotencyKey);
          reject(signal?.reason ?? new Error("The swarm subtask was stopped."));
        };
        if (signal?.aborted === true) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        reader.waiters.set(idempotencyKey, (entry) => {
          reader.waiters.delete(idempotencyKey);
          signal?.removeEventListener("abort", onAbort);
          try {
            resolve(settle(entry));
          } catch (error) {
            reject(error);
          }
        });
        if (!reader.following) void read(swarmId, reader);
      });
    },

    cancel: ({ swarmId, idempotencyKey }) => hub.cancel?.(swarmId, idempotencyKey),

    serveRelay(idempotencyKey, handler) {
      const member: ServedMember = { handler, asks: new Map() };
      served.set(idempotencyKey, member);
      return () => {
        if (served.get(idempotencyKey) === member) served.delete(idempotencyKey);
      };
    },

    async relay(idempotencyKey, request) {
      const member = served.get(idempotencyKey);
      if (member === undefined) throw new Error("No running swarm subtask has this key.");
      return member.handler(request);
    },
  };
}

/** The worker's route: `POST` an ask with its lease, and wait there for the answer. */
export const SWARM_RELAY_PATH = "/swarm/v1/relay";
/** The longest one such request waits on the hub. A worker without an answer by then sends the ask again. */
export const SWARM_RELAY_WAIT_MS = 25_000;
/** The longest pause between two reads of the open asks while the hub does not answer them. */
const SWARM_RELAY_RETRY_MS = 5_000;
/** An ask whose worker has not repeated it for this long is dropped: its member ended or lost its lease. */
const SWARM_RELAY_STALE_MS = 60_000;
/** The open asks one member may have on the hub. The society's own limit is lower and counts all of its asks. */
const SWARM_RELAY_MAX_OPEN = 16;

/**
 * The planner's half of the relay routes, for a {@link SwarmHubPort} that reaches its hub over HTTP. `send` makes one
 * call with the operator's credential to a path below `/swarm/v1/swarms/{id}`, a `POST` when it has a body, and
 * resolves with the JSON answer.
 */
export function createSwarmRelayPort(
  send: (swarmId: string, path: string, body?: JsonObject) => Promise<unknown>,
): Required<Pick<SwarmHubPort, "relays" | "answerRelay">> {
  return {
    async relays(swarmId) {
      const listed = ownField(recordOf(await send(swarmId, "/relays")), "relays");
      if (!Array.isArray(listed)) throw new Error("The swarm hub returned no list of asks.");
      return listed.flatMap((entry: unknown) => {
        const ask = parseSwarmRelayAsk(entry);
        const taskId = ownField(recordOf(entry), "taskId");
        return ask === undefined || typeof taskId !== "string" ? [] : [{ ...ask, taskId }];
      });
    },
    answerRelay: (swarmId, { taskId, relayId }, answer) =>
      send(swarmId, "/relays", { taskId, relayId, answer: { ...answer } }),
  };
}

const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
const isId = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= 256;

/** An ask read from a request or a hub's answer; undefined when it is not one. */
export function parseSwarmRelayAsk(value: unknown): SwarmRelayAsk | undefined {
  const record = recordOf(value);
  const relayId = ownField(record, "relayId");
  const kind = ownField(record, "kind");
  const memberId = ownField(record, "memberId");
  const question = ownField(record, "question");
  const context = ownField(record, "context");
  if (!isId(relayId) || !isId(memberId) || (kind !== "ask" && kind !== "delegate"))
    return undefined;
  if (typeof question !== "string" || question.trim() === "") return undefined;
  if (context !== undefined && typeof context !== "string") return undefined;
  return { relayId, kind, memberId, question, ...(context === undefined ? {} : { context }) };
}

/** An answer read from a request or a hub's answer; undefined when it is not one. */
export function parseSwarmRelayAnswer(value: unknown): SwarmRelayAnswer | undefined {
  const record = recordOf(value);
  const ok = ownField(record, "ok");
  const memberId = ownField(record, "memberId");
  const reply = ownField(record, "reply");
  const error = ownField(record, "error");
  if (ok === true && isId(memberId) && typeof reply === "string")
    return { ok: true, memberId, reply };
  return ok === false && typeof error === "string" ? { ok: false, error } : undefined;
}

/** The hub's half of the relay: it holds each ask between the worker that waits on it and the planner that answers. */
export interface SwarmRelayExchange {
  /**
   * Adds the ask, or joins it when its worker repeats it, and waits at most `waitMs` for the answer. Undefined when
   * there is none yet. The caller has checked the lease, and takes `taskId` from it.
   */
  ask(
    swarmId: string,
    relay: SwarmMemberRelay,
    wait: { readonly waitMs: number; readonly signal?: AbortSignal },
  ): Promise<SwarmRelayAnswer | undefined>;
  /** The asks without an answer, for the planner. */
  open(swarmId: string): readonly SwarmMemberRelay[];
  /** Hands an answer to the waiting worker. False when no such ask is open. */
  answer(
    swarmId: string,
    relay: Pick<SwarmMemberRelay, "taskId" | "relayId">,
    answer: SwarmRelayAnswer,
  ): boolean;
}

interface OpenRelay {
  readonly relay: SwarmMemberRelay;
  readonly answered: AbortController;
  answer?: SwarmRelayAnswer;
  waiting: number;
  seenAt: number;
}

/**
 * Asks live in the hub's memory only. After a restart the worker's next repeat brings an ask back, and the planner
 * still has the answer if it gave one, so nothing is asked twice.
 */
export function createSwarmRelayExchange(
  options: { readonly now?: () => number } = {},
): SwarmRelayExchange {
  const now = options.now ?? Date.now;
  const swarms = new Map<string, Map<string, OpenRelay>>();
  const keyOf = ({ taskId, relayId }: Pick<SwarmMemberRelay, "taskId" | "relayId">): string =>
    `${JSON.stringify(taskId)},${JSON.stringify(relayId)}`;
  const liveIn = (swarmId: string): Map<string, OpenRelay> | undefined => {
    const asks = swarms.get(swarmId);
    if (asks === undefined) return undefined;
    for (const [key, { waiting, seenAt }] of asks)
      if (waiting === 0 && now() - seenAt >= SWARM_RELAY_STALE_MS) asks.delete(key);
    if (asks.size === 0) swarms.delete(swarmId);
    return asks;
  };

  return {
    async ask(swarmId, relay, { waitMs, signal }) {
      const asks = liveIn(swarmId) ?? new Map<string, OpenRelay>();
      const key = keyOf(relay);
      let open = asks.get(key);
      if (open === undefined) {
        const others = [...asks.values()].filter((other) => other.relay.taskId === relay.taskId);
        if (others.length >= SWARM_RELAY_MAX_OPEN)
          return { ok: false, error: `This member has ${others.length} open asks already.` };
        open = { relay, answered: new AbortController(), waiting: 0, seenAt: now() };
        asks.set(key, open);
      }
      swarms.set(swarmId, asks);
      open.waiting += 1;
      await eitherAborts(
        [open.answered.signal, ...(signal === undefined ? [] : [signal])],
        Number.isFinite(waitMs) ? Math.min(Math.max(0, waitMs), SWARM_RELAY_WAIT_MS) : 0,
      );
      open.waiting -= 1;
      open.seenAt = now();
      if (open.answer !== undefined && signal?.aborted !== true) asks.delete(key);
      return open.answer;
    },

    open: (swarmId) =>
      [...(liveIn(swarmId)?.values() ?? [])]
        .filter((ask) => ask.answer === undefined)
        .map((ask) => ask.relay),

    answer(swarmId, relay, answer) {
      const open = liveIn(swarmId)?.get(keyOf(relay));
      if (open === undefined) return false;
      open.answer ??= answer;
      open.answered.abort();
      return true;
    },
  };
}

/** Resolves when one of `signals` aborts, or after `ms`. */
function eitherAborts(signals: readonly AbortSignal[], ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    for (const signal of signals) signal.addEventListener("abort", done, { once: true });
    if (signals.some((signal) => signal.aborted)) done();
  });
}
