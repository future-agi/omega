// Watching a society tree as it runs: one concern. `StudioSocietyWatch.run` calls core's runSocietyTree with the
// caller's charter, candidates, policy and options, and only observes: it adds a journal (the caller's still gets
// every event), wraps the society's role bidding model (each bid it returns is passed back unchanged) and the node
// diagnostics, and passes the run's signal. Each journaled event becomes one `event` frame at once, keeping core's
// sequence; a finished task's event also carries what its member's model calls reported (`tokens`, `costUsd`), which core
// leaves out of its stream, and neither when that is not known. Around them go `start` (the root goal and candidates),
// `bid`, `formed` (a node's roster, from the `agent.society.formed` record of the runtime's own result once the node's
// members settle) and `end`. Metadata too large for a frame is left out of it (`metadataLeftOut` gives its size), never cut.

import {
  createSocietyTreeControl,
  currentModelStreamForward,
  knownModelPrice,
  modelCallPrice,
  modelResponseServiceTier,
  runSocietyTree,
  societyTreeControlHasTask,
  withModelStreamForward,
  type Charter, type JsonObject, type ModelStreamForward, type RoleBiddingModel, type RunSocietyTreeOptions, type SocietyCandidate, type SocietyNodeDiagnosticInput,
  type SocietyTreeControl, type SocietyTreeResult, type SocietyTreeStreamEvent
} from "@omega/core";
import {
  STUDIO_SOCIETY_PROTOCOL,
  studioCallCostUsd,
  type StudioSocietyBidOutcome, type StudioSocietyControlAction, type StudioSocietyControlResult, type StudioSocietyFrame
} from "@omega/studio-protocol";
import { usageOf } from "../calls/model-calls.js";

/** Event metadata larger than this (as JSON) is left out of its frame. */
export const STUDIO_SOCIETY_MAX_METADATA = 16 * 1024;
/** A bid rationale longer than this is left out of its frame. */
export const STUDIO_SOCIETY_MAX_RATIONALE = 2_000;

export type StudioSocietyPolicy = Parameters<typeof runSocietyTree>[2];

export interface StudioSocietyWatchOptions {
  /** Receives each frame as it happens (in a run: `emitStudioCustom`). */
  readonly emit: (frame: StudioSocietyFrame) => void;
  /** Names each society execution (`<prefix>:1`, `<prefix>:2`, ...). */
  readonly prefix: string;
  /** The enclosing Studio run id, used by the member-control route. */
  readonly runId?: string;
  readonly signal?: AbortSignal | undefined;
}

/** The live societies of one Studio run. A hold covers the run: every society it has, and each one it starts until a release. */
interface RunSocieties {
  /** Each live tree's control, by the execution id its frames carry (`society`). */
  readonly controls: Map<string, SocietyTreeControl>;
  /** Who is paused in each live tree, by the same execution id. */
  readonly pauses: Map<string, PausedMembers>;
  hold?: { readonly note?: string } | undefined;
}

/**
 * Who is paused in one society tree, read from the tree's own events. A pause covers one member in one node, and core's
 * resume answers yes for any task it knows, so this says whether a task id names a pause that is there.
 */
class PausedMembers {
  private readonly memberByTask = new Map<string, string>();
  private readonly paused = new Set<string>();

  see({ kind, nodeId, metadata }: SocietyTreeStreamEvent): void {
    if (typeof metadata?.taskId !== "string" || typeof metadata.memberId !== "string") return;
    const member = JSON.stringify([nodeId, metadata.memberId]);
    this.memberByTask.set(metadata.taskId, member);
    if (kind !== "agent.control") return;
    if (metadata.action === "paused") this.paused.add(member);
    else if (metadata.action === "resumed" || metadata.action === "stopping") this.paused.delete(member);
  }

  has(taskId: string): boolean {
    const member = this.memberByTask.get(taskId);
    return member !== undefined && this.paused.has(member);
  }
}

const MEMBER_SEGMENT = "member:";

interface ReportedCalls { tokens: number | null; costUsd: number | null }

/**
 * What each member's model calls reported, from the stream events core forwards. An event names the member and not the
 * task, so while a member works on several tasks at once the figures wait for the last of them to finish. One call with
 * no token count or no price leaves that figure out for all of them: a part of a cost must not look like all of it. A
 * provider that does not stream forwards nothing, so its tasks carry no figure.
 */
class MemberSpend {
  private readonly calls = new Map<string, ReportedCalls>();
  /** The tasks each member works on now. */
  private readonly open = new Map<string, Set<string>>();

  readonly see: ModelStreamForward = (event, from) => {
    if (event.kind !== "model.stream.completed" || !from.segment.startsWith(MEMBER_SEGMENT)) return;
    const memberId = from.segment.slice(MEMBER_SEGMENT.length);
    const usage = usageOf(event.response?.usage);
    const before = this.calls.get(memberId) ?? { tokens: 0, costUsd: 0 };
    this.calls.set(memberId, {
      tokens: plus(before.tokens, usage?.totalTokens ?? null),
      costUsd: plus(before.costUsd, event.response?.usage?.costUsd ?? listCost(from.model, usage, event.response))
    });
  };

  /** The figures an event of the tree carries: those of the member's open tasks, once the last of them is finished. */
  of({ kind, nodeId, metadata }: SocietyTreeStreamEvent): { readonly tokens?: number; readonly costUsd?: number } {
    if (typeof metadata?.memberId !== "string") return {};
    const { memberId } = metadata;
    const task = JSON.stringify([nodeId, metadata.subtaskId]);
    const open = this.open.get(memberId) ?? new Set<string>();
    if (kind === "agent.task.delegated") this.open.set(memberId, open.add(task));
    if (kind !== "agent.task.completed") return {};
    open.delete(task);
    if (open.size > 0) return {};
    const calls = this.calls.get(memberId);
    this.calls.delete(memberId);
    return {
      ...(calls === undefined || calls.tokens === null ? {} : { tokens: calls.tokens }),
      ...(calls === undefined || calls.costUsd === null ? {} : { costUsd: calls.costUsd })
    };
  }
}

const plus = (sum: number | null, value: number | null): number | null => (sum === null || value === null ? null : sum + value);

/** A call at its model's built-in list price; null without a price or without token counts. */
function listCost(model: string, usage: ReturnType<typeof usageOf>, response: Parameters<typeof modelResponseServiceTier>[0] | undefined): number | null {
  const listed = knownModelPrice(model);
  if (listed === undefined) return null;
  const serviceTier = response === undefined ? undefined : modelResponseServiceTier(response);
  return studioCallCostUsd(usage, modelCallPrice(listed, {
    ...(serviceTier === undefined ? {} : { serviceTier }), ...(usage?.inputTokens == null ? {} : { inputTokens: usage.inputTokens })
  }));
}

const SOCIETY_CONTROL_REGISTRY = Symbol.for("omega.studio.society-control.v2");

function societyControls(): Map<string, RunSocieties> {
  const holder = globalThis as unknown as Record<symbol, Map<string, RunSocieties> | undefined>;
  return (holder[SOCIETY_CONTROL_REGISTRY] ??= new Map<string, RunSocieties>());
}

/** A society control as the route sends it to the process that owns the run's societies. */
export interface StudioSocietyControlCall {
  readonly runId: string;
  readonly scope: "member" | "swarm";
  readonly taskId?: string;
  readonly action: StudioSocietyControlAction;
  readonly note?: string;
  /** The society a member action is for; without it the task id must belong to one live society only. */
  readonly society?: string;
}
/** What the owning process answers: the control's result, or the live societies that share the task id (nothing was done). */
export type StudioSocietyControlOutcome = StudioSocietyControlResult | { readonly status: "ambiguous"; readonly societies: readonly string[] };
/** Apply a route control in the process that owns the society tree. */
export async function controlStudioSociety(request: StudioSocietyControlCall): Promise<StudioSocietyControlOutcome> {
  const base = { runId: request.runId, scope: request.scope, action: request.action, ...(request.taskId === undefined ? {} : { taskId: request.taskId }) };
  const run = societyControls().get(request.runId);
  if (run === undefined) return { ...base, status: "not_running" };
  if (request.scope === "swarm") {
    if (request.action === "hold") {
      run.hold = { ...(request.note === undefined ? {} : { note: request.note }) };
      for (const control of run.controls.values()) control.hold(request.note);
    } else if (request.action === "release") {
      run.hold = undefined;
      for (const control of run.controls.values()) control.release(request.note);
      if (run.controls.size === 0) societyControls().delete(request.runId);
    } else return { ...base, status: "not_running" };
    return { ...base, status: "delivered" };
  }
  const { taskId, society } = request;
  if (taskId === undefined) return { ...base, status: "not_running" };
  // A member verb takes only a task of one of this run's live trees; any other id is not running here. Trees that run
  // at once can share task ids (one declared society id), so the trees that know the id are found before any acts.
  const holders = [...run.controls].filter(([id, control]) => (society === undefined || society === id) && societyTreeControlHasTask(control, taskId));
  if (holders.length > 1) return { status: "ambiguous", societies: holders.map(([id]) => id) };
  const [holder] = holders;
  if (holder === undefined) return { ...base, status: "not_running" };
  const [id, control] = holder;
  const status = request.action === "resume" ? resumeMember(control, run.pauses.get(id), taskId, request.note)
    : await controlMember(control, request.action, taskId, request.note);
  return { ...base, status };
}

/**
 * Resumes the member of one task where that task is. A task whose member is not paused there is `not_running` and nothing
 * is sent: the member may be paused in another node, and a "resumed" for this one would hide that. While the swarm is
 * held the resume is taken and `queued`: the next task still waits for the release.
 */
function resumeMember(control: SocietyTreeControl, pauses: PausedMembers | undefined, taskId: string, note: string | undefined):
  StudioSocietyControlResult["status"] {
  if (pauses?.has(taskId) !== true || !control.resume(taskId, note)) return "not_running";
  return control.getWorkBlockReason() === undefined ? "delivered" : "queued";
}

async function controlMember(control: SocietyTreeControl, action: StudioSocietyControlAction, taskId: string, note: string | undefined):
  Promise<StudioSocietyControlResult["status"]> {
  if (action === "pause") return control.pause(taskId, note) ? "delivered" : "not_running";
  if (action === "stop") return control.stop(taskId, note) ? "delivered" : "not_running";
  if (action !== "steer") return "not_running";
  // The control answers at once for a task that is not this tree's running member. Otherwise the note is queued on
  // the member's lane, and its provider-boundary delivery is reported in the stream.
  // A member on a swarm hub's worker is reached through the hub.
  const delivery = (control.remote ?? control).steer(taskId, note ?? "");
  void delivery.catch(() => undefined);
  const early = await Promise.race([delivery, new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined)))]).catch(() => undefined);
  if (early?.status === "not_running" || early?.status === "delivered") return early.status;
  return "queued";
}

function registerSocietyControl(runId: string | undefined, control: SocietyTreeControl, society: string, pauses: PausedMembers): void {
  if (runId === undefined) return;
  const run = societyControls().get(runId) ?? { controls: new Map<string, SocietyTreeControl>(), pauses: new Map<string, PausedMembers>() };
  societyControls().set(runId, run);
  run.controls.set(society, control);
  run.pauses.set(society, pauses);
  if (run.hold !== undefined) control.hold(run.hold.note);
}

function unregisterSocietyControl(runId: string | undefined, society: string): void {
  const run = runId === undefined ? undefined : societyControls().get(runId);
  run?.controls.delete(society);
  run?.pauses.delete(society);
  // A held run stays known, so its next society starts held and a release still reaches it.
  if (run?.controls.size === 0 && run.hold === undefined) societyControls().delete(runId!);
}

/** Forgets a hold nobody released, once the step that starts the run's societies has ended. */
export function endStudioSocieties(runId: string): void {
  societyControls().delete(runId);
}

export class StudioSocietyWatch {
  private executions = 0;
  private readonly watched = new WeakMap<SocietyTreeResult, string>();

  constructor(private readonly options: StudioSocietyWatchOptions) {}

  /** The execution id of the society that returned `result` (undefined for one it did not run). */
  seen(result: SocietyTreeResult): string | undefined {
    return this.watched.get(result);
  }

  async run(rootCharter: Charter, candidates: readonly SocietyCandidate[], policy: StudioSocietyPolicy = {}, options: RunSocietyTreeOptions = {}):
    Promise<SocietyTreeResult> {
    this.executions += 1;
    const society = `${this.options.prefix}:${this.executions}`;
    const execution = new SocietyExecution(society, this.options.emit);
    execution.start(rootCharter.goal, policy?.societyId ?? null, candidates);
    const control = options.control ?? createSocietyTreeControl({ actor: "studio" });
    registerSocietyControl(this.options.runId, control, society, execution.pauses);
    let result: SocietyTreeResult;
    try {
      result = await withModelStreamForward(execution.forward(currentModelStreamForward()),
        () => runSocietyTree(rootCharter, candidates, policy, execution.wrap({ ...options, control }, this.options.signal)));
    } catch (error) {
      execution.end(false, `the society stopped: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      unregisterSocietyControl(this.options.runId, society);
    }
    execution.end(result.rootResult.succeeded, result.rootResult.terminationReason);
    this.watched.set(result, society);
    return result;
  }
}

class SocietyExecution {
  private frame = 0;
  private lastSequence = -1;
  private events = 0;
  private readonly goals = new Map<string, Set<string>>();
  private readonly formed = new Set<string>();
  readonly pauses = new PausedMembers();
  private readonly spend = new MemberSpend();

  constructor(private readonly society: string, private readonly emit: (frame: StudioSocietyFrame) => void) {}

  start(goal: string, rootNodeId: string | null, candidates: readonly SocietyCandidate[]): void {
    if (rootNodeId !== null) this.goals.set(goal, new Set([rootNodeId]));
    this.send({ type: "start", goal, rootNodeId, candidates: candidates.map((candidate) => ({ id: candidate.id, name: candidate.name })) });
  }

  end(succeeded: boolean, reason: string | null): void {
    this.send({ type: "end", succeeded, reason, events: this.events });
  }

  /** Counts what members' model calls report, and passes each event on to the run that listens around the society, if any. */
  forward(outer: ModelStreamForward | undefined): ModelStreamForward {
    return (event, from) => {
      this.spend.see(event, from);
      return outer?.(event, from);
    };
  }

  wrap(options: RunSocietyTreeOptions, signal: AbortSignal | undefined): RunSocietyTreeOptions {
    const bidder = options.runtimeOptions?.roleBiddingModel;
    const stop = combined(options.signal ?? options.runtimeOptions?.signal, signal);
    return {
      ...options,
      ...(stop === undefined ? {} : { signal: stop }),
      journal: {
        append: (event) => {
          this.fromCore(event);
          options.journal?.append(event);
        }
      },
      onNodeDiagnostic: (input) => {
        this.diagnostic(input);
        options.onNodeDiagnostic?.(input);
      },
      ...(bidder === undefined ? {} : { runtimeOptions: { ...options.runtimeOptions, roleBiddingModel: this.watchBids(bidder) } })
    };
  }

  private fromCore(event: SocietyTreeStreamEvent): void {
    this.events += 1;
    this.pauses.see(event);
    if (event.kind === "agent.society.expanded" && typeof event.metadata?.goal === "string") {
      const nodes = this.goals.get(event.metadata.goal) ?? new Set<string>();
      nodes.add(event.nodeId);
      this.goals.set(event.metadata.goal, nodes);
    }
    const metadata = boundedMetadata(event.metadata === undefined ? undefined : { ...event.metadata, ...this.spend.of(event) });
    this.send({ type: "event", runId: event.runId, sequence: event.sequence, timestamp: event.timestamp, kind: event.kind, nodeId: event.nodeId,
      ...metadata });
    this.lastSequence = Math.max(this.lastSequence, event.sequence);
  }

  private diagnostic(input: SocietyNodeDiagnosticInput): void {
    if (this.formed.has(input.nodeId) || input.runResult === undefined) return;
    const formed = input.runResult.trace.events.filter((item) => item.kind === "agent.society.formed" && item.society !== undefined);
    const record = formed.filter((item) => item.society?.id === input.nodeId).at(-1) ?? formed.at(-1);
    if (record?.society === undefined) return;
    this.formed.add(input.nodeId);
    this.send({ type: "formed", nodeId: input.nodeId,
      members: record.society.members.map((member) => ({ memberId: member.endpoint.id, role: member.role })) });
  }

  private watchBids(bidder: RoleBiddingModel): RoleBiddingModel {
    return (context) => {
      const record = (outcome: StudioSocietyBidOutcome, fitScore: number | null, rationale: string | null) => {
        const nodes = this.goals.get(context.goal);
        this.send({ type: "bid", nodeId: nodes?.size === 1 ? [...nodes][0]! : null, goal: context.goal, role: context.role.name,
          memberId: context.candidate.id, outcome, fitScore,
          rationale: rationale !== null && rationale.length <= STUDIO_SOCIETY_MAX_RATIONALE ? rationale : null });
      };
      const settle = (bid: Awaited<ReturnType<RoleBiddingModel>>) => {
        if (bid === null || bid === undefined) record("abstained", null, null);
        else record("bid", Number.isFinite(bid.fitScore) ? bid.fitScore : null, typeof bid.rationale === "string" ? bid.rationale : null);
        return bid;
      };
      let returned: ReturnType<RoleBiddingModel>;
      try { returned = bidder(context); }
      catch (error) { record("failed", null, null); throw error; }
      if (returned !== null && typeof returned === "object" && typeof (returned as Promise<unknown>).then === "function") {
        return (returned as Promise<Awaited<ReturnType<RoleBiddingModel>>>).then(settle, (error: unknown) => { record("failed", null, null); throw error; });
      }
      return settle(returned as Awaited<ReturnType<RoleBiddingModel>>);
    };
  }

  private send(body: DistributiveOmit<StudioSocietyFrame, "protocol" | "society" | "frame" | "after">): void {
    this.frame += 1;
    const frame = { protocol: STUDIO_SOCIETY_PROTOCOL, society: this.society, frame: this.frame, after: this.lastSequence, ...body } as StudioSocietyFrame;
    // A broken sink must never change what the society decides.
    try { this.emit(frame); } catch { /* ignored */ }
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function boundedMetadata(metadata: JsonObject | undefined): { readonly metadata: JsonObject | null; readonly metadataLeftOut?: number } {
  if (metadata === undefined) return { metadata: null };
  const size = JSON.stringify(metadata).length;
  return size <= STUDIO_SOCIETY_MAX_METADATA ? { metadata } : { metadata: null, metadataLeftOut: size };
}

function combined(first: AbortSignal | undefined, second: AbortSignal | undefined): AbortSignal | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return AbortSignal.any([first, second]);
}
