import type { SwarmWorkerIdentity } from "./identity.js";

export interface SwarmChannelDenial {
  readonly code?: string;
  readonly senderId?: string;
  readonly channel?: string;
  readonly recipientIds?: readonly string[];
  readonly messageKind?: string;
  readonly detail?: string;
  readonly at?: number;
  readonly atMs?: number;
  readonly timestamp?: string | number;
}

export interface SwarmChannelDecision {
  readonly allowed: boolean;
  readonly denial?: SwarmChannelDenial;
  readonly denialReason?: SwarmChannelDenial;
  readonly reason?: string;
  readonly at?: number;
  readonly atMs?: number;
  readonly timestamp?: string | number;
  readonly metrics?: {
    readonly senderId?: string;
    readonly senderMessagesInWindow?: number;
    readonly rateLimit?: number;
    readonly rateWindowMs?: number;
    readonly denied?: boolean;
    readonly denialCode?: string;
  };
}

export type SwarmChannelDenialInput = SwarmChannelDenial;
export type SwarmChannelDecisionInput = SwarmChannelDecision;

export type TripwireKind = "spend_overrun" | "message_spike" | "repeated_denials" | "stalled_lease";
export const TRIPWIRE_KINDS: readonly TripwireKind[] = [
  "spend_overrun",
  "message_spike",
  "repeated_denials",
  "stalled_lease",
];

export interface SwarmTripwireWorker
  extends Partial<
    Pick<
      SwarmWorkerIdentity,
      | "orgId"
      | "swarmId"
      | "squadId"
      | "role"
      | "tenantId"
      | "principal"
      | "sandboxRef"
      | "epoch"
      | "sessionId"
    >
  > {
  readonly workerId: string;
  readonly orgId: string;
  readonly swarmId: string;
}

export interface TripwireMessageEvent {
  readonly at?: number;
  readonly atMs?: number;
  readonly timestamp?: string | number;
}

export interface TripwireThresholdRule {
  readonly threshold?: number;
  readonly value?: number;
  readonly windowMs?: number;
  readonly maxMessages?: number;
  readonly maxDenials?: number;
  readonly ratePerSecond?: number;
  readonly amount?: number;
  readonly max?: number;
  readonly limit?: number;
  readonly count?: number;
  readonly durationMs?: number;
  readonly window?: number;
  readonly windowSeconds?: number;
}

export interface SwarmTripwireThresholds {
  readonly spendOverrun?: number | TripwireThresholdRule;
  readonly messageSpike?: number | TripwireThresholdRule;
  readonly repeatedDenials?: number | TripwireThresholdRule;
  readonly stalledLease?: number | TripwireThresholdRule;
  readonly spend_overrun?: number | TripwireThresholdRule;
  readonly message_spike?: number | TripwireThresholdRule;
  readonly repeated_denials?: number | TripwireThresholdRule;
  readonly stalled_lease?: number | TripwireThresholdRule;
  readonly windowMs?: number;
  readonly messageWindowMs?: number;
  readonly denialWindowMs?: number;
  readonly messageWindow?: number;
  readonly denialWindow?: number;
}

export type SwarmTripwireThresholdMap = Readonly<Record<string, SwarmTripwireThresholds>>;

/** What a person is shown when a tripwire paused a worker: which one, what was measured, and its limit. */
export interface NeedsYouCard {
  readonly type: "needs-you";
  readonly id: string;
  readonly kind: TripwireKind;
  readonly triggerKind: TripwireKind;
  readonly trigger: TripwireKind;
  readonly measuredValue: number;
  readonly value: number;
  readonly measured: number;
  readonly threshold: number;
  readonly timestamp: string;
  readonly timestampMs: number;
  readonly at: number;
  readonly paused: true;
  readonly reason: TripwireKind;
  readonly orgId: string;
  readonly swarmId: string;
  readonly workerId: string;
  readonly squadId?: string;
  readonly role?: string;
  readonly sessionId?: string;
  readonly worker: Readonly<SwarmTripwireWorker>;
  readonly context: {
    readonly orgId: string;
    readonly swarmId: string;
    readonly workerId: string;
    readonly squadId?: string;
    readonly role?: string;
    readonly sessionId?: string;
  };
  readonly payload: {
    readonly kind: TripwireKind;
    readonly measuredValue: number;
    readonly threshold: number;
    readonly timestamp: string;
    readonly workerId: string;
    readonly swarmId: string;
    readonly orgId: string;
  };
}

export interface TripwirePauseReceipt {
  readonly id: string;
  readonly action: "pause" | "resume";
  readonly kind?: TripwireKind;
  readonly workerId: string;
  readonly swarmId: string;
  readonly orgId: string;
  readonly actor: string;
  readonly actorType: "system" | "human";
  readonly timestamp: string;
  readonly at: number;
  readonly card?: NeedsYouCard | undefined;
}

export interface TripwireState {
  readonly worker: Readonly<SwarmTripwireWorker>;
  readonly paused: boolean;
  readonly epoch: number | undefined;
  readonly card?: NeedsYouCard | undefined;
  readonly spendBaseline: number;
  readonly messageTimestamps: readonly number[];
  readonly denialTimestamps: readonly number[];
  readonly lastProgressAt?: number;
}

export interface TripwireObservation {
  readonly triggered: boolean;
  readonly paused: boolean;
  readonly card?: NeedsYouCard | undefined;
  readonly receipt?: TripwirePauseReceipt;
  readonly measuredValue: number;
  readonly threshold: number;
}

export interface HumanResumeActor {
  readonly kind?: string;
  readonly type?: string;
  readonly actorType?: string;
  readonly id?: string;
  readonly actorId?: string;
  readonly principal?: string;
}

/** Settings of the tripwires: limits for all swarms or for single ones, and a hook that hears of each pause. */
export interface SwarmTripwireOptions {
  readonly thresholds?: SwarmTripwireThresholdMap | SwarmTripwireThresholds;
  readonly thresholdsBySwarm?: SwarmTripwireThresholdMap;
  readonly swarmThresholds?: SwarmTripwireThresholdMap;
  readonly swarmId?: string;
  readonly defaultThresholds?: SwarmTripwireThresholds;
  readonly now?: () => number;
  readonly onPause?: (card: NeedsYouCard, receipt: TripwirePauseReceipt) => void;
}

export class TripwireResumeError extends Error {
  readonly code: "human_required" | "not_paused";

  constructor(code: "human_required" | "not_paused", message: string) {
    super(message);
    this.name = "TripwireResumeError";
    this.code = code;
  }
}

interface MutableWorkerState {
  readonly worker: SwarmTripwireWorker;
  paused: boolean;
  epoch: number | undefined;
  card?: NeedsYouCard | undefined;
  spendBaseline: number;
  messageTimestamps: number[];
  denialTimestamps: number[];
  lastProgressAt?: number;
  lastSpend: number;
}

const DEFAULT_THRESHOLDS: Required<
  Pick<
    SwarmTripwireThresholds,
    "spendOverrun" | "messageSpike" | "repeatedDenials" | "stalledLease"
  >
> & {
  readonly windowMs: number;
} = {
  spendOverrun: Number.POSITIVE_INFINITY,
  messageSpike: Number.POSITIVE_INFINITY,
  repeatedDenials: Number.POSITIVE_INFINITY,
  stalledLease: Number.POSITIVE_INFINITY,
  windowMs: 60_000,
};

const finiteNonNegative = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;

const ruleValue = (value: number | TripwireThresholdRule | undefined, fallback: number): number => {
  if (typeof value === "number") return finiteNonNegative(value, fallback);
  return finiteNonNegative(
    value?.threshold ??
      value?.value ??
      value?.amount ??
      value?.maxMessages ??
      value?.maxDenials ??
      value?.max ??
      value?.limit ??
      value?.count ??
      value?.durationMs ??
      (value?.ratePerSecond === undefined
        ? undefined
        : value.ratePerSecond *
          ((value.windowMs ??
            (value.windowSeconds === undefined ? 60_000 : value.windowSeconds * 1_000)) /
            1_000)),
    fallback,
  );
};

const ruleWindow = (
  value: number | TripwireThresholdRule | undefined,
  fallback: number,
): number => {
  const candidate =
    typeof value === "number"
      ? undefined
      : (value?.windowMs ??
        value?.window ??
        (value?.windowSeconds === undefined ? undefined : value.windowSeconds * 1_000));
  return finiteNonNegative(candidate, fallback) || fallback;
};

const workerKey = (worker: Pick<SwarmTripwireWorker, "orgId" | "swarmId" | "workerId">): string =>
  `${worker.orgId}\u0000${worker.swarmId}\u0000${worker.workerId}`;

const workerCopy = (worker: SwarmTripwireWorker): SwarmTripwireWorker => ({ ...worker });

const isThresholdConfig = (
  value: SwarmTripwireThresholdMap | SwarmTripwireThresholds,
): value is SwarmTripwireThresholds =>
  Object.keys(value).some((key) =>
    [
      "spendOverrun",
      "messageSpike",
      "repeatedDenials",
      "stalledLease",
      "spend_overrun",
      "message_spike",
      "repeated_denials",
      "stalled_lease",
    ].includes(key),
  );

const isTripwireOptions = (
  value: SwarmTripwireOptions | SwarmTripwireThresholdMap,
): value is SwarmTripwireOptions =>
  Object.keys(value).some((key) =>
    [
      "thresholds",
      "thresholdsBySwarm",
      "swarmThresholds",
      "defaultThresholds",
      "now",
      "onPause",
      "swarmId",
    ].includes(key),
  );

const actorName = (actor: HumanResumeActor | null | undefined): string =>
  actor?.id ??
  actor?.actorId ??
  (actor && Object.hasOwn(actor, "principal") ? actor.principal : undefined) ??
  "human";

const isHuman = (actor: HumanResumeActor | null | undefined): boolean =>
  actor?.kind?.toLowerCase() === "human" ||
  actor?.type?.toLowerCase() === "human" ||
  actor?.actorType?.toLowerCase() === "human";

const observation = (
  state: MutableWorkerState,
  measuredValue: number,
  threshold: number,
  card?: NeedsYouCard,
  receipt?: TripwirePauseReceipt,
): TripwireObservation => ({
  triggered: card !== undefined,
  paused: state.paused,
  ...(card === undefined ? {} : { card }),
  ...(receipt === undefined ? {} : { receipt }),
  measuredValue,
  threshold,
});

/** Pauses a single worker that overspends, sends too many messages, is denied too often or stalls on its lease. Its state is in memory. */
export class SwarmTripwireManager {
  private readonly states = new Map<string, MutableWorkerState>();
  private readonly thresholds: SwarmTripwireThresholdMap;
  private readonly defaults: SwarmTripwireThresholds;
  private readonly clock: () => number;
  private readonly pauseHook?: SwarmTripwireOptions["onPause"];
  private readonly receiptLog: TripwirePauseReceipt[] = [];
  private sequence = 0;

  constructor(options: SwarmTripwireOptions | SwarmTripwireThresholdMap = {}) {
    const input = isTripwireOptions(options) ? options : { thresholds: options };
    const configured = input.thresholds ?? input.thresholdsBySwarm ?? input.swarmThresholds ?? {};
    const direct = isThresholdConfig(configured);
    this.thresholds = direct
      ? input.swarmId === undefined
        ? {}
        : { [input.swarmId]: configured }
      : configured;
    this.defaults = input.defaultThresholds ?? (direct ? configured : {});
    this.clock = input.now ?? (() => Date.now());
    this.pauseHook = input.onPause;
  }

  private stateFor(worker: SwarmTripwireWorker): MutableWorkerState {
    const key = workerKey(worker);
    const known = this.states.get(key);
    if (known !== undefined) return known;
    const created: MutableWorkerState = {
      worker: workerCopy(worker),
      paused: false,
      epoch: worker.epoch,
      spendBaseline: 0,
      messageTimestamps: [],
      denialTimestamps: [],
      lastSpend: 0,
    };
    this.states.set(key, created);
    return created;
  }

  private rules(worker: SwarmTripwireWorker): {
    readonly spend: number;
    readonly message: number;
    readonly denial: number;
    readonly lease: number;
    readonly messageWindowMs: number;
    readonly denialWindowMs: number;
  } {
    const configured = Object.hasOwn(this.thresholds, worker.swarmId)
      ? this.thresholds[worker.swarmId]!
      : {};
    const merged = { ...DEFAULT_THRESHOLDS, ...this.defaults, ...configured };
    const spendValue =
      configured.spend_overrun ??
      configured.spendOverrun ??
      this.defaults.spend_overrun ??
      this.defaults.spendOverrun ??
      merged.spendOverrun;
    const messageValue =
      configured.message_spike ??
      configured.messageSpike ??
      this.defaults.message_spike ??
      this.defaults.messageSpike ??
      merged.messageSpike;
    const denialValue =
      configured.repeated_denials ??
      configured.repeatedDenials ??
      this.defaults.repeated_denials ??
      this.defaults.repeatedDenials ??
      merged.repeatedDenials;
    const leaseValue =
      configured.stalled_lease ??
      configured.stalledLease ??
      this.defaults.stalled_lease ??
      this.defaults.stalledLease ??
      merged.stalledLease;
    const defaultWindow =
      finiteNonNegative(merged.windowMs, DEFAULT_THRESHOLDS.windowMs) ||
      DEFAULT_THRESHOLDS.windowMs;
    const messageWindow =
      finiteNonNegative(merged.messageWindowMs ?? merged.messageWindow, defaultWindow) ||
      defaultWindow;
    const denialWindow =
      finiteNonNegative(merged.denialWindowMs ?? merged.denialWindow, defaultWindow) ||
      defaultWindow;
    return {
      spend: ruleValue(spendValue, Number.POSITIVE_INFINITY),
      message: ruleValue(messageValue, Number.POSITIVE_INFINITY),
      denial: ruleValue(denialValue, Number.POSITIVE_INFINITY),
      lease: ruleValue(leaseValue, Number.POSITIVE_INFINITY),
      messageWindowMs: ruleWindow(messageValue, messageWindow),
      denialWindowMs: ruleWindow(denialValue, denialWindow),
    };
  }

  private pause(
    state: MutableWorkerState,
    kind: TripwireKind,
    measuredValue: number,
    threshold: number,
    at: number,
  ): TripwireObservation {
    if (state.paused && state.card !== undefined)
      return observation(state, measuredValue, threshold);
    state.paused = true;
    const sessionId = Object.hasOwn(state.worker, "sessionId") ? state.worker.sessionId : undefined;
    const card: NeedsYouCard = {
      type: "needs-you",
      id: `needs-you-${++this.sequence}`,
      kind,
      triggerKind: kind,
      trigger: kind,
      measuredValue,
      value: measuredValue,
      measured: measuredValue,
      threshold,
      timestamp: new Date(at).toISOString(),
      timestampMs: at,
      at,
      paused: true,
      reason: kind,
      orgId: state.worker.orgId,
      swarmId: state.worker.swarmId,
      workerId: state.worker.workerId,
      ...(state.worker.squadId === undefined ? {} : { squadId: state.worker.squadId }),
      ...(state.worker.role === undefined ? {} : { role: state.worker.role }),
      ...(sessionId === undefined ? {} : { sessionId }),
      worker: workerCopy(state.worker),
      context: {
        orgId: state.worker.orgId,
        swarmId: state.worker.swarmId,
        workerId: state.worker.workerId,
        ...(state.worker.squadId === undefined ? {} : { squadId: state.worker.squadId }),
        ...(state.worker.role === undefined ? {} : { role: state.worker.role }),
        ...(sessionId === undefined ? {} : { sessionId }),
      },
      payload: {
        kind,
        measuredValue,
        threshold,
        timestamp: new Date(at).toISOString(),
        workerId: state.worker.workerId,
        swarmId: state.worker.swarmId,
        orgId: state.worker.orgId,
      },
    };
    state.card = card;
    const receipt: TripwirePauseReceipt = {
      id: `tripwire-receipt-${++this.sequence}`,
      action: "pause",
      kind,
      workerId: state.worker.workerId,
      swarmId: state.worker.swarmId,
      orgId: state.worker.orgId,
      actor: "tripwire",
      actorType: "system",
      timestamp: card.timestamp,
      at,
      card,
    };
    this.receiptLog.push(receipt);
    this.pauseHook?.(card, receipt);
    return observation(state, measuredValue, threshold, card, receipt);
  }

  observeSpend(
    worker: SwarmTripwireWorker,
    spendOrEvent:
      | number
      | {
          readonly spend?: number;
          readonly cost?: number;
          readonly amount?: number;
          readonly at?: number;
        },
    at = this.clock(),
  ): TripwireObservation {
    const state = this.stateFor(worker);
    const spend =
      typeof spendOrEvent === "number"
        ? spendOrEvent
        : (spendOrEvent.spend ?? spendOrEvent.cost ?? spendOrEvent.amount ?? 0);
    const observedAt = typeof spendOrEvent === "number" ? at : (spendOrEvent.at ?? at);
    const measured = Math.max(0, spend - state.spendBaseline);
    state.lastSpend = spend;
    const threshold = this.rules(worker).spend;
    return measured > threshold
      ? this.pause(state, "spend_overrun", measured, threshold, observedAt)
      : observation(state, measured, threshold);
  }

  recordSpend = this.observeSpend.bind(this);
  ingestSpend = this.observeSpend.bind(this);

  addSpend(worker: SwarmTripwireWorker, amount: number, at = this.clock()): TripwireObservation {
    const state = this.stateFor(worker);
    return this.observeSpend(worker, state.lastSpend + Math.max(0, amount), at);
  }

  recordSpendAmount = this.addSpend.bind(this);

  observeMessage(
    worker: SwarmTripwireWorker,
    event: number | TripwireMessageEvent = this.clock(),
  ): TripwireObservation {
    const state = this.stateFor(worker);
    const at =
      typeof event === "number"
        ? event
        : (event.at ??
          event.atMs ??
          (typeof event.timestamp === "number"
            ? event.timestamp
            : typeof event.timestamp === "string"
              ? Date.parse(event.timestamp)
              : this.clock()));
    const { message, messageWindowMs } = this.rules(worker);
    state.messageTimestamps = state.messageTimestamps.filter(
      (stamp) => at - stamp < messageWindowMs,
    );
    state.messageTimestamps.push(at);
    const measured = state.messageTimestamps.length;
    return measured > message
      ? this.pause(state, "message_spike", measured, message, at)
      : observation(state, measured, message);
  }

  recordMessage = this.observeMessage.bind(this);
  ingestMessage = this.observeMessage.bind(this);

  observeDenial(
    worker: SwarmTripwireWorker,
    denial?:
      | SwarmChannelDenialInput
      | SwarmChannelDecisionInput
      | { readonly denied?: boolean; readonly at?: number }
      | string
      | number,
    at = this.clock(),
  ): TripwireObservation {
    const decision = typeof denial === "object" && denial !== null ? denial : undefined;
    if (decision !== undefined && "allowed" in decision && decision.allowed) {
      const state = this.stateFor(worker);
      const threshold = this.rules(worker).denial;
      return observation(state, 0, threshold);
    }
    if (decision !== undefined && "denied" in decision && decision.denied === false) {
      const state = this.stateFor(worker);
      const threshold = this.rules(worker).denial;
      return observation(state, 0, threshold);
    }
    const state = this.stateFor(worker);
    const eventAt =
      typeof denial === "number"
        ? denial
        : decision !== undefined && "at" in decision && typeof decision.at === "number"
          ? decision.at
          : decision !== undefined && "atMs" in decision && typeof decision.atMs === "number"
            ? decision.atMs
            : decision !== undefined &&
                "timestamp" in decision &&
                typeof decision.timestamp === "number"
              ? decision.timestamp
              : decision !== undefined &&
                  "timestamp" in decision &&
                  typeof decision.timestamp === "string"
                ? Date.parse(decision.timestamp)
                : at;
    const { denial: threshold, denialWindowMs } = this.rules(worker);
    state.denialTimestamps = state.denialTimestamps.filter(
      (stamp) => eventAt - stamp < denialWindowMs,
    );
    state.denialTimestamps.push(eventAt);
    const measured = state.denialTimestamps.length;
    return measured > threshold
      ? this.pause(state, "repeated_denials", measured, threshold, eventAt)
      : observation(state, measured, threshold);
  }

  recordDenial = this.observeDenial.bind(this);
  ingestDenial = this.observeDenial.bind(this);

  observeLease(
    worker: SwarmTripwireWorker,
    progress:
      | number
      | {
          readonly lastProgressAt?: number;
          readonly progressAt?: number;
          readonly lastHeartbeatAt?: number;
          readonly heartbeatAt?: number;
          readonly lastActivityAt?: number;
          readonly at?: number;
        },
    at = this.clock(),
  ): TripwireObservation {
    const state = this.stateFor(worker);
    const progressAt =
      typeof progress === "number"
        ? progress
        : (progress.lastProgressAt ??
          progress.progressAt ??
          progress.lastHeartbeatAt ??
          progress.heartbeatAt ??
          progress.lastActivityAt);
    const observedAt = typeof progress === "number" ? at : (progress.at ?? at);
    if (progressAt === undefined) {
      state.lastProgressAt = observedAt;
      return observation(state, 0, this.rules(worker).lease);
    }
    state.lastProgressAt = progressAt;
    const threshold = this.rules(worker).lease;
    const measured = Math.max(0, observedAt - progressAt);
    return measured > threshold
      ? this.pause(state, "stalled_lease", measured, threshold, observedAt)
      : observation(state, measured, threshold);
  }

  recordLeaseProgress(worker: SwarmTripwireWorker, progressAt = this.clock()): TripwireObservation {
    const state = this.stateFor(worker);
    state.lastProgressAt = progressAt;
    return observation(state, 0, this.rules(worker).lease);
  }

  checkStalledLease(
    worker: SwarmTripwireWorker,
    progressOrAt = this.clock(),
    observedAt?: number,
  ): TripwireObservation {
    if (observedAt !== undefined) return this.observeLease(worker, progressOrAt, observedAt);
    const state = this.stateFor(worker);
    const threshold = this.rules(worker).lease;
    if (state.lastProgressAt === undefined)
      return this.observeLease(worker, progressOrAt, progressOrAt);
    const measured = Math.max(0, progressOrAt - state.lastProgressAt);
    return measured > threshold
      ? this.pause(state, "stalled_lease", measured, threshold, progressOrAt)
      : observation(state, measured, threshold);
  }

  observeStalledLease = this.checkStalledLease.bind(this);

  heartbeat = (worker: SwarmTripwireWorker, at = this.clock()): TripwireObservation =>
    this.recordLeaseProgress(worker, at);
  recordLease = this.observeLease.bind(this);
  ingestLease = this.observeLease.bind(this);

  resumeWorker(
    worker: SwarmTripwireWorker,
    actor: HumanResumeActor | null | undefined,
  ): TripwirePauseReceipt {
    if (!isHuman(actor) || actorName(actor) === worker.workerId)
      throw new TripwireResumeError(
        "human_required",
        "Only a human may resume a tripwire-paused worker.",
      );
    const state = this.stateFor(worker);
    if (!state.paused)
      throw new TripwireResumeError("not_paused", "Worker is not paused by a tripwire.");
    const at = this.clock();
    state.paused = false;
    state.card = undefined;
    state.spendBaseline = state.lastSpend;
    state.messageTimestamps = [];
    state.denialTimestamps = [];
    state.lastProgressAt = at;
    const receipt: TripwirePauseReceipt = {
      id: `tripwire-receipt-${++this.sequence}`,
      action: "resume",
      workerId: state.worker.workerId,
      swarmId: state.worker.swarmId,
      orgId: state.worker.orgId,
      actor: actorName(actor),
      actorType: "human",
      timestamp: new Date(at).toISOString(),
      at,
    };
    this.receiptLog.push(receipt);
    return receipt;
  }

  receipts(
    worker?: Pick<SwarmTripwireWorker, "orgId" | "swarmId" | "workerId">,
  ): readonly TripwirePauseReceipt[] {
    if (worker === undefined) return [...this.receiptLog];
    return this.receiptLog.filter(
      (receipt) =>
        receipt.orgId === worker.orgId &&
        receipt.swarmId === worker.swarmId &&
        receipt.workerId === worker.workerId,
    );
  }

  isPaused(worker: SwarmTripwireWorker): boolean {
    return this.stateFor(worker).paused;
  }

  paused(worker: SwarmTripwireWorker): boolean {
    return this.isPaused(worker);
  }

  state(worker: SwarmTripwireWorker): TripwireState {
    const state = this.stateFor(worker);
    return {
      worker: workerCopy(state.worker),
      paused: state.paused,
      epoch: state.epoch,
      ...(state.card === undefined ? {} : { card: state.card }),
      spendBaseline: state.spendBaseline,
      messageTimestamps: [...state.messageTimestamps],
      denialTimestamps: [...state.denialTimestamps],
      ...(state.lastProgressAt === undefined ? {} : { lastProgressAt: state.lastProgressAt }),
    };
  }

  cards(): readonly NeedsYouCard[] {
    return [...this.states.values()].flatMap((state) =>
      state.card === undefined ? [] : [state.card],
    );
  }

  needsYouCards(): readonly NeedsYouCard[] {
    return this.cards();
  }

  getState(worker: SwarmTripwireWorker): TripwireState {
    return this.state(worker);
  }

  needsYou(worker: SwarmTripwireWorker): NeedsYouCard | undefined {
    return this.stateFor(worker).card;
  }
}

export class SwarmWorkerTripwires extends SwarmTripwireManager {}

export class TripwireManager extends SwarmTripwireManager {}

export const createSwarmTripwires = (
  options: SwarmTripwireOptions | SwarmTripwireThresholdMap = {},
): SwarmTripwireManager => new SwarmTripwireManager(options);
