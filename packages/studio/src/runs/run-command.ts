// A thread run that carries a LangGraph Command (`POST /threads/{id}/runs` with `{ command }`, as LangGraph's run create takes
// it): it resumes the thread's run that waits at an interrupt, and answers with that run (or, for a native update or goto, the
// run that carries on) as a run start does. A LangGraph bridge entry takes the command as resumeRun does (one native
// Command(resume=..., update=..., goto=...) for the adapter). A native workflow takes `resume` as the waiting interrupts'
// answers, with `update` and `goto` beside it as one decision (decision-update.ts): one new run writes the update and runs
// the goto targets next (decision-goto.ts). A native goto adds its targets to the step that resumes the waiting node; without `resume` it runs them and the run waits at the same interrupt again.

import type { AgentWorkflow, JsonObject, JsonValue } from "@omega/core";
import { runRowSync } from "./run-row.js";
import type { StudioInterruptDecisionRequest } from "../interrupts/decisions.js";
import {
  StudioProtocolError, type StudioInterrupt, type StudioLangGraphCommand
} from "@omega/studio-protocol";
import { BRIDGE_ENTRY_KIND, type BridgePendingInterruptsApp } from "@omega/studio-adapter-bridge";
import { checkNativeGoto } from "../interrupts/decision-goto.js";
import { startDecisionUpdate } from "../interrupts/decision-update.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import { admitRunAction, startAdmittedExecution } from "../routes/run-actions.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { idempotencyFingerprint, idempotencyKeyOf } from "../threads/idempotency.js";
import { clientGone, joinStudioRun } from "../threads/run-join.js";
import { answerStudioRun, prefersAsync, prefersEarly, startedHead, threadFromState, waitingRequest } from "../threads/run-start.js";
import { readRunViewWithRecord } from "../summary/run-record.js";
import { assertNativeHeadForResume } from "./continue.js";
import { refuseOlderRun } from "./newest-run.js";
import { declaredChannels, repeatedWithoutReducer, repeatedWithoutReducerRefusal } from "./update-pairs.js";

/**
 * How a run request's command was taken, by request: `resume` (a LangGraph run resumed: write-receipts.ts receipts it as a
 * resume, then lets go of `release`, the hold that keeps the run's pauses from being synced before the receipt decides them),
 * `decision` (interrupt decisions, which receipt themselves), or `replayed` (a keyed retry that decided nothing again).
 */
export interface StudioRunCommandTaken {
  readonly how: "resume" | "decision" | "replayed";
  readonly release?: () => void;
}
const TAKEN = new WeakMap<object, StudioRunCommandTaken>();

/** How the run start `req` took its command; undefined for a request with none. */
export function studioRunCommandOf(req: object): StudioRunCommandTaken | undefined {
  return TAKEN.get(req);
}

/**
 * Resumes `threadId`'s waiting run with `command` and answers with the run, as a run start answers. `taken` is the request
 * write-receipts.ts sees (the route's own, before a stream start derives one from it).
 */
export async function startStudioRunCommand(
  context: StudioRouteContext, threadId: string | null, command: StudioLangGraphCommand, body: JsonValue, taken: object,
  /** The request's allowUnfingerprintedCheckpoint: the resume of a checkpoint written before graph fingerprints goes ahead only when this is true. */
  allowUnfingerprintedCheckpoint?: boolean
): Promise<void> {
  const { req, state, url } = context;
  if (threadId === null) {
    throw new StudioProtocolError("invalid_run", "A run command resumes a thread's waiting run: send it as a thread run", 400, { field: "command" });
  }
  state.controls.deploymentStop.assertRunning();
  threadFromState(state, threadId);
  const background = prefersAsync(req);
  const key = idempotencyKeyOf(req.headers);
  if (key !== undefined) {
    const begun = state.devStore.idempotency.begin(key, idempotencyFingerprint(req.method ?? "POST", url.pathname, body));
    if (begun.kind === "replay") {
      TAKEN.set(taken, { how: "replayed" });
      context.res.setHeader("idempotent-replayed", "true");
      await answerStudioRun(context, begun.resourceId, background);
      return;
    }
  }
  // The key names the run that carries on from the moment it has started, as a run start's does; a command that failed
  // before anything started frees the key again.
  let attached = false;
  const started = (runId: string) => { if (key !== undefined && !attached) { attached = true; state.devStore.idempotency.attach(key, "run", runId); } };
  let runId: string;
  try { runId = await dispatch(context, threadId, command, background, (how) => TAKEN.set(taken, how), started, allowUnfingerprintedCheckpoint === true); }
  catch (error) { if (key !== undefined && !attached) state.devStore.idempotency.abandon(key); throw error; }
  started(runId);
  const status = background ? 202 : 200;
  if (key !== undefined) state.devStore.idempotency.complete(key, status);
  context.reply.json(status, await readRunViewWithRecord(state, runId), { location: `/studio/v1/runs/${encodeURIComponent(runId)}` });
}

/** Takes the command; resolves with the run that carries on once it has started (background) or settled. */
async function dispatch(
  context: StudioRouteContext, threadId: string, command: StudioLangGraphCommand, background: boolean,
  took: (taken: StudioRunCommandTaken) => void, started: (runId: string) => void, unfingerprinted: boolean
): Promise<string> {
  const { state } = context;
  const pending = await waitingOn(context, threadId);
  const { runId, entryId, checkpointId } = pending[0]!;
  // A front that authorized this command on a set of runs names them in x-omega-command-runs; a run created and paused after
  // that check is outside the set, and the command is refused for it to be sent again (it is only ever narrowed by the header).
  const authorized = authorizedRuns(context);
  if (authorized !== undefined && !authorized.has(runId)) {
    throw new StudioProtocolError("invalid_run", `Thread ${threadId}'s waiting run changed while the command was authorized; send the command again`, 409,
      { threadId, retryable: true });
  }
  // A waiting command that asks for it (`Prefer: respond-early`) names the run that carries on in the response head as soon as
  // that run is known, as a plain waiting start does (run-start.ts); the body is the run as it ended. Sent once, after the
  // command was taken, so a command refused before then is still an ordinary error answer.
  const early = !background && prefersEarly(context.req);
  let headed = false;
  const announce = (id: string): void => {
    if (!early || headed) return;
    headed = true;
    try { context.reply.head(200, startedHead(id, threadId), { id, entryId, threadId, status: "running" }); } catch { /* the answer below still names the run */ }
  };
  const kind = (entryId === null ? undefined : state.entries.get(entryId)?.kind) ?? "unknown";
  if (kind === BRIDGE_ENTRY_KIND) {
    // As resumeRun: the run's own checkpoint, and the command checked against the LangGraph interrupts it waits at. As
    // resumeRun's write receipt does, the run's pauses are held from syncing until the receipt has decided them.
    const release = state.controls.interrupts.hold(runId);
    const waiting = background ? undefined : waitingRequest(context);
    try {
      const admitted = await admitRunAction(state, runId, "resume", context);
      try {
        await assertNativeHeadForResume(admitted.context.fixture.app as BridgePendingInterruptsApp | undefined, admitted.context.fixture.workflow,
          await state.devStore.runStore.index.get(runId), runId, threadId, checkpointId, [], () => refuseOlderRun(state.devStore, runId, threadId), admitted.edit);
      } catch (error) { admitted.release?.(); throw error; }
      took({ how: "resume", release });
      const execution = startAdmittedExecution(admitted.context, { kind: "resume", runId, request: { checkpointId, command, ...(unfingerprinted ? { allowUnfingerprintedCheckpoint: true } : {}) } }, admitted.release,
        { onRunId: (id) => { started(id); waiting?.follow(id); announce(id); } });
      if (background) await execution.started;
      else {
        await execution.completed;
        await joinStudioRun(state, runId, clientGone(context.res));
      }
    } catch (error) { release(); throw error; }
    finally { waiting?.done(); }
    return runId;
  }
  const refuse = (field: string, message: string): never => {
    throw new StudioProtocolError("invalid_run", message, 400, { field, entryKind: kind, threadId });
  };
  if (!Object.hasOwn(command, "resume") && command.goto === undefined) {
    refuse("command.resume", `A ${kind} entry's waiting interrupt takes command.resume, its answer; command.update goes with it, and command.goto goes with it or runs alone`);
  }
  // Checked against the graph before any interrupt is claimed: a refused goto leaves the run waiting.
  const goto = command.goto === undefined ? undefined : checkNativeGoto(await graphOf(context, entryId, runId), command.goto);
  // An empty update changes nothing, as in LangGraph: the decision answers the interrupt and carries no update.
  const written = Object.hasOwn(command, "update") ? updateWrite(command.update, refuse, declaredChannels(state, entryId)) : undefined;
  const update = written === undefined || Object.keys(written.object).length === 0 ? {}
    : { update: written.object, ...(written.pairs === undefined ? {} : { updatePairs: written.pairs }) };
  const { decisions } = state.controls;
  if (!Object.hasOwn(command, "resume")) {
    // A goto without an answer: the goto's targets run, and the run waits at the same interrupt again (as LangGraph's
    // Command(goto=...) alone does). Nothing is decided, so no interrupt is claimed and no decision receipt is written.
    took({ how: "decision" });
    const carriedUpdate = written === undefined || Object.keys(written.object).length === 0 ? [] : [written.pairs ?? written.object];
    const carried = await startDecisionUpdate(state, runId, carriedUpdate, [], pending[0]!.checkpointId, context, goto);
    started(carried.runId);
    announce(carried.runId);
    if (!background) {
      await carried.execution.completed.catch(() => undefined);
      await joinStudioRun(state, carried.runId, clientGone(context.res));
    }
    return carried.runId;
  }
  refuseAnotherQuestions(state, threadId, pending, command.resume as JsonValue);
  const answers = answersFor(pending, command.resume as JsonValue);
  took({ how: "decision" });
  const actor = studioReceiptActor(context);
  // The update goes with the first decision: the server writes it once, with every answer and the goto, in one new run.
  // A command with an update or goto takes neither switch: its 409 stands (decisions.ts).
  const switched = unfingerprinted ? { allowUnfingerprintedCheckpoint: true as const } : {};
  const outcomes = answers.length === 1
    ? [await decisions.resolve(state, answers[0]!.interruptId, { decision: "answer", answer: answers[0]!.answer, ...update, ...switched }, actor, undefined, context, goto)]
    : await decisions.resolveMany(state, { resolutions: answers.map((item, index): StudioInterruptDecisionRequest & { interruptId: string } => ({
      interruptId: item.interruptId, decision: "answer", answer: item.answer, ...(index === 0 ? update : {}), ...switched
    })) }, actor, context, goto);
  const outcome = outcomes[0]!;
  started(outcome.runId);
  announce(outcome.runId);
  if (!background) {
    await outcome.execution.completed.catch(() => undefined);
    await joinStudioRun(state, outcome.runId, clientGone(context.res));
  }
  return outcome.runId;
}

/**
 * With one interrupt waiting, any object is its answer (answersFor), except one whose keys all are ids of other interrupts: that
 * answer was sent twice, or is for a question that is gone, and must not answer the one that waits now. A key is such an id when an
 * interrupt has it, or when it begins with a run of this thread; how a key looks says nothing (`mcp:tool:search` is an answer).
 */
function refuseAnotherQuestions(state: StudioServerState, threadId: string, pending: readonly StudioInterrupt[], resume: JsonValue): void {
  if (pending.length !== 1 || typeof resume !== "object" || resume === null || Array.isArray(resume)) return;
  const only = pending[0]!, ids = Object.keys(resume), { interrupts } = state.controls;
  if (ids.length === 0 || ids.length > 256 || Object.hasOwn(resume, only.id)) return;
  const runs = state.devStore.threads.runsOf(threadId), rows = ids.map((id) => interrupts.store.get(id));
  if (!ids.every((id, index) => rows[index] !== undefined || runs.some((runId) => id.startsWith(`${runId}:`)))) return;
  const twice = rows.some((row) => row !== undefined && row.status !== "pending" && interrupts.view(row).threadId === threadId);
  throw new StudioProtocolError("invalid_run",
    `${twice ? "This question has been answered already; another one waits" : "No question with this interrupt id waits here; another one does"}. Nothing ran. `
      + "Read the run and answer the question that waits by its own id.",
    409, { refusal: twice ? "interrupt_already_answered" : "interrupt_not_pending", interruptIds: ids, pendingInterruptIds: [only.id] });
}

/**
 * A native update as the object `decisions.resolve` takes. LangGraph's Command.update is an object or a list of (key, value)
 * pairs; pairs become the object they name. A key repeated on a declared reducer channel keeps every value: `pairs` is then the
 * whole list in order, and the write applies each through the reducer (update-pairs.ts); a key repeated on a channel without a
 * reducer is refused, as LangGraph's one-value-per-step rule refuses it. The decision's 1 to 100 keys rule (studio-protocol
 * interrupt.ts) holds for a non-empty result, so more than 100 keys is refused here, before anything is decided. An empty update
 * is returned as the empty object: it writes nothing.
 */
function updateWrite(
  update: unknown, refuse: (field: string, message: string) => never, channels: Readonly<Record<string, unknown>>
): { readonly object: JsonObject; readonly pairs?: ReadonlyArray<readonly [string, JsonValue]> } {
  const isObject = typeof update === "object" && update !== null && !Array.isArray(update);
  if (!isObject && !Array.isArray(update)) return refuse("command.update", "command.update must be an object of state channels or a list of [channel, value] pairs");
  const entries: Array<[string, JsonValue]> = [];
  if (Array.isArray(update)) {
    for (const pair of update) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || pair[0] === "") {
        return refuse("command.update", "command.update pairs are [channel, value] with a non-empty channel name");
      }
      entries.push([pair[0], pair[1] as JsonValue]);
    }
    const repeated = repeatedWithoutReducer(entries, channels);
    if (repeated !== undefined) throw repeatedWithoutReducerRefusal(repeated);
  }
  const object = isObject ? (update as JsonObject) : Object.fromEntries(entries);
  const count = Object.keys(object).length;
  if (count > 100 || entries.length > 100) return refuse("command.update", "command.update must name at most 100 state channels");
  return new Set(entries.map(([key]) => key)).size === entries.length ? { object } : { object, pairs: entries };
}

/** The graph a native goto is checked against: the entry's as the run that carries on runs it, else the waiting run's. */
async function graphOf(context: StudioRouteContext, entryId: string | null, runId: string): Promise<AgentWorkflow> {
  const { state } = context;
  const current = entryId === null ? undefined : state.executions.get(entryId)?.fixture.workflow;
  const ran = current ?? runRowSync(state.devStore.index, runId)?.workflow ?? (await state.devStore.runs.get(runId))?.workflow;
  if (ran === undefined) throw new StudioProtocolError("entry_unavailable", `Run ${runId}'s graph is not available here, so a goto cannot be checked`, 409, { runId });
  return ran;
}

/** The most run ids a front's x-omega-command-runs header can name: a thread's waiting runs and its newest are few. */
const COMMAND_RUNS_LIMIT = 64;

/**
 * The runs the front authorized the command on (its x-omega-command-runs header, a JSON list of run ids); undefined when none
 * was sent, or when this Studio is not behind a front (the header is then any client's, and is not read). A header that
 * appears more than once, is not a JSON list of at most 64 strings, or is longer than 8 KiB is refused with a fixed 400
 * that is not retryable: a front sends it once and well formed, so it is not silently narrowed to nothing.
 */
function authorizedRuns({ req, state }: Pick<StudioRouteContext, "req" | "state">): ReadonlySet<string> | undefined {
  if (state.identity?.mode !== "serve") return undefined;
  const raw = req.rawHeaders ?? [];
  const values: string[] = [];
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === "x-omega-command-runs") values.push(raw[index + 1]!);
  if (values.length === 0) return undefined;
  const refuse = () => new StudioProtocolError("invalid_request", "The command's authorized runs could not be read.", 400);
  if (values.length !== 1 || values[0]!.length > 8192) throw refuse();
  let value: unknown;
  try { value = JSON.parse(values[0]!); } catch { throw refuse(); }
  if (!Array.isArray(value) || value.length > COMMAND_RUNS_LIMIT || value.some((id) => typeof id !== "string")) throw refuse();
  return new Set(value as string[]);
}

/** What a thread run command on `threadId` would take, read once the interrupts are synced. */
export interface StudioThreadCommandRuns {
  /** The pending interrupts of the thread's newest run that has any: the run the command resumes (empty: none waits). */
  readonly pending: readonly StudioInterrupt[];
  /**
   * Every run the command can resume: each run on the thread with a pending interrupt, and the thread's newest run. A front
   * that authorizes a command authorizes each of them, from this same view, and sends the set with the command
   * (x-omega-command-runs): a run still under way that pauses before the command is taken is outside it and is refused there.
   * Reading the set recovers the thread's runs and syncs their interrupt rows first, as every read of the queue does, so a
   * caller that is then refused has still caused that bookkeeping (it writes no decision and no receipt).
   */
  readonly runIds: readonly string[];
}

/** The one view both the command and its authorization read: after the thread's runs are recovered and their rows synced. */
export async function studioThreadCommandRuns(state: StudioServerState, threadId: string): Promise<StudioThreadCommandRuns> {
  const { interrupts } = state.controls;
  state.controls.recover();
  await interrupts.syncAll();
  const rows = interrupts.store.list().map((row) => interrupts.view(row)).filter((row) => row.status === "pending" && row.threadId === threadId);
  const runs = state.devStore.threads.runsOf(threadId);
  const newest = [...runs].reverse().find((runId) => rows.some((row) => row.runId === runId));
  const runIds = new Set(rows.map((row) => row.runId));
  if (runs.length > 0) runIds.add(runs.at(-1)!);
  return { pending: newest === undefined ? [] : rows.filter((row) => row.runId === newest), runIds: runs.filter((runId) => runIds.has(runId)) };
}

/** The pending interrupts of the thread's newest run that has any; 409 no_waiting_interrupt when none waits. */
async function waitingOn(context: StudioRouteContext, threadId: string): Promise<readonly StudioInterrupt[]> {
  const { pending } = await studioThreadCommandRuns(context.state, threadId);
  if (pending.length === 0) {
    throw new StudioProtocolError("no_waiting_interrupt", `Thread ${threadId} has no run waiting at an interrupt, so there is nothing for the command to resume`,
      409, { threadId });
  }
  return pending;
}

/**
 * A native run's answers from `resume`: with one interrupt waiting, `resume` itself (or a map of exactly its id to the answer);
 * with several, a map of their interrupt ids to answers that answers each once.
 */
function answersFor(pending: readonly StudioInterrupt[], resume: JsonValue): Array<{ interruptId: string; answer: JsonValue }> {
  const isMap = typeof resume === "object" && resume !== null && !Array.isArray(resume);
  if (pending.length === 1) {
    const only = pending[0]!;
    const keyed = isMap && Object.keys(resume).length === 1 && Object.hasOwn(resume, only.id);
    return [{ interruptId: only.id, answer: keyed ? (resume as JsonObject)[only.id]! : resume }];
  }
  const ids = pending.map((row) => row.id);
  if (!isMap || Object.keys(resume).length !== ids.length || !ids.every((id) => Object.hasOwn(resume, id))) {
    throw new StudioProtocolError("invalid_run", `${ids.length} interrupts wait: command.resume maps each of their ids to its answer`, 400,
      { field: "command.resume", interruptIds: ids });
  }
  return ids.map((id) => ({ interruptId: id, answer: (resume as JsonObject)[id]! }));
}
