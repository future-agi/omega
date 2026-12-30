// A run's own checkpoints as a worker sends them to its parent: one concern. A checkpoint holds every step so far, so sent whole
// after each step a run costs the square of its length: at some 600 small steps its events were past what one attempt may send.
// Here an event names its checkpoint and carries only the difference to the one sent before it (runs/checkpoint-difference.ts).
// The worker makes each difference against the checkpoint exactly as the parent has it, and applies it as the parent will: what
// does not come through that is sent whole. A parent that did not ask for differences (StudioWorkerRunRequest) gets none.

import { createHash } from "node:crypto";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowRunOutput,
  AgentWorkflowStreamEvent,
  JsonObject,
  JsonValue,
} from "@omega/core";
import {
  applyDifference,
  differenceBetween,
  type JsonDifference,
} from "../runs/checkpoint-difference.js";

/** What makes an event's checkpoint of the one before it; the event's own `checkpoint` is then only `{ id }`. */
export interface StudioWorkerCheckpointDelta {
  /** The root checkpoint the parent took last. */
  readonly baseId: string;
  readonly difference: JsonDifference;
}

/** An event as it is sent, with its length as JSON (in UTF-16 units); no length: past the engine's longest string. */
export interface SentWorkerEvent {
  readonly event: JsonObject;
  readonly checkpointDelta?: StudioWorkerCheckpointDelta;
  readonly length: number | undefined;
}

interface SentCheckpoint {
  /** The runner's own object, as the event had it. */
  readonly source: AgentWorkflowCheckpoint | undefined;
  /** The checkpoint `digest` is a difference to; undefined when the digest is of the whole checkpoint. */
  readonly baseId: string | undefined;
  readonly digest: string;
}

/** The worker's side: what the parent has of the run's checkpoints, and how the next one is sent. */
export class WorkerCheckpointSender {
  private readonly given: ReadonlySet<AgentWorkflowCheckpoint>;
  private readonly sent = new Map<string, SentCheckpoint>();
  /** The last root checkpoint as the parent has it; undefined: the next one goes whole. */
  private base: AgentWorkflowCheckpoint | undefined;
  /** About how long that checkpoint is as JSON, and all that were sent together. */
  private baseLength = 0;
  private whole = 0;

  constructor(
    given: readonly AgentWorkflowCheckpoint[] = [],
    private readonly differences = false,
  ) {
    this.given = new Set(given);
    const last = given.at(-1),
      text = last === undefined ? undefined : jsonText(last);
    if (text === undefined) return;
    // A copy: the runner goes on from its own.
    if (differences) this.base = JSON.parse(text) as AgentWorkflowCheckpoint;
    this.baseLength = text.length;
    // The result holds these too. Each is longer than the one before it, so together about half of as many of the last.
    this.whole = (text.length * given.length) / 2;
  }

  /** The event as it is sent. `source` is the runner's checkpoint that `event.checkpoint` was made of. */
  take(event: JsonObject, source?: AgentWorkflowCheckpoint): SentWorkerEvent {
    const checkpoint = rootCheckpointOf(event);
    if (checkpoint === undefined) return { event, length: jsonText(event)?.length };
    return this.asDifference(event, checkpoint, source) ?? this.asWhole(event, checkpoint, source);
  }

  /** The parent may not have taken the last event: the next checkpoint goes whole. */
  lost(): void {
    this.base = undefined;
  }

  /** About how long the run's checkpoints are as JSON, all together and whole. */
  get wholeLength(): number {
    return this.whole;
  }

  /** The run with each checkpoint the parent has already named by its id only; the parent puts them back (worker/attempts.ts). */
  named(run: AgentWorkflowRunOutput): AgentWorkflowRunOutput {
    let before: AgentWorkflowCheckpoint | undefined;
    let beforeHeld = false;
    const checkpoints = run.checkpoints.map((checkpoint) => {
      const held = this.holds(checkpoint, beforeHeld ? before : undefined);
      before = checkpoint;
      beforeHeld = held;
      return held ? ({ id: checkpoint.id } as AgentWorkflowCheckpoint) : checkpoint;
    });
    return { ...run, checkpoints };
  }

  private asDifference(
    event: JsonObject,
    checkpoint: AgentWorkflowCheckpoint,
    source: AgentWorkflowCheckpoint | undefined,
  ): SentWorkerEvent | undefined {
    const { base } = this;
    if (base === undefined) return undefined;
    const text = differenceText(base, checkpoint);
    if (text === undefined || text.length >= this.baseLength) return undefined;
    const difference = JSON.parse(text) as JsonDifference;
    let taken: unknown;
    try {
      taken = applyDifference(base, difference);
    } catch {
      return undefined;
    }
    if ((taken as AgentWorkflowCheckpoint).id !== checkpoint.id) return undefined;
    const named = { ...event, checkpoint: { id: checkpoint.id } };
    const rest = jsonText(named);
    if (rest === undefined) return undefined;
    this.remember(checkpoint.id, { source, baseId: base.id, digest: digest(text) });
    this.took(taken as AgentWorkflowCheckpoint, this.baseLength + text.length);
    const checkpointDelta = { baseId: base.id, difference };
    return { event: named, checkpointDelta, length: rest.length + text.length + base.id.length };
  }

  private asWhole(
    event: JsonObject,
    checkpoint: AgentWorkflowCheckpoint,
    source: AgentWorkflowCheckpoint | undefined,
  ): SentWorkerEvent {
    const own = jsonText(checkpoint),
      rest = jsonText({ ...event, checkpoint: 0 });
    if (own === undefined || rest === undefined) return { event, length: undefined };
    this.remember(checkpoint.id, { source, baseId: undefined, digest: digest(own) });
    this.took(
      this.differences ? (JSON.parse(own) as AgentWorkflowCheckpoint) : undefined,
      own.length,
    );
    return { event, length: rest.length - 1 + own.length };
  }

  private took(base: AgentWorkflowCheckpoint | undefined, length: number): void {
    this.base = base;
    this.baseLength = length;
    this.whole += length;
  }

  private remember(id: string, checkpoint: SentCheckpoint): void {
    this.sent.set(id, checkpoint);
  }

  /** Whether the parent has this checkpoint as it is now. `before` is the one before it in the run, when the parent has that. */
  private holds(
    checkpoint: AgentWorkflowCheckpoint,
    before: AgentWorkflowCheckpoint | undefined,
  ): boolean {
    if (this.given.has(checkpoint)) return true;
    const sent = this.sent.get(checkpoint.id);
    if (sent === undefined) return false;
    // Nobody has read its steps, so nobody has changed them; to read them here would make a copy of each for each checkpoint.
    if (sent.source === checkpoint && stepsUnread(checkpoint)) return true;
    const text =
      sent.baseId === undefined
        ? jsonText(checkpoint)
        : before?.id === sent.baseId
          ? differenceText(before, checkpoint)
          : undefined;
    return text !== undefined && digest(text) === sent.digest;
  }
}

/** The event with its checkpoint whole again. `newest` is the attempt's last root checkpoint as the parent has it. */
export function withWholeCheckpoint(
  event: AgentWorkflowStreamEvent,
  delta: StudioWorkerCheckpointDelta | undefined,
  newest: AgentWorkflowCheckpoint | undefined,
): AgentWorkflowStreamEvent {
  if (delta === undefined) return event;
  const id = event.checkpoint?.id;
  if (id === undefined || newest === undefined || newest.id !== delta.baseId)
    throw new Error(
      "The worker sent a checkpoint as a difference to one that Studio does not have",
    );
  const checkpoint = applyDifference(newest, delta.difference) as AgentWorkflowCheckpoint;
  if (checkpoint.id !== id)
    throw new Error(`The worker's difference does not make checkpoint ${id}`);
  return { ...event, checkpoint };
}

/** The checkpoint of the run itself that an event holds, not one of a run inside it. */
function rootCheckpointOf(event: JsonObject): AgentWorkflowCheckpoint | undefined {
  if (Array.isArray(event.path) && event.path.length > 0) return undefined;
  const { checkpoint } = event;
  return typeof checkpoint === "object" &&
    checkpoint !== null &&
    !Array.isArray(checkpoint) &&
    typeof checkpoint.id === "string"
    ? (checkpoint as unknown as AgentWorkflowCheckpoint)
    : undefined;
}

function stepsUnread({ state }: AgentWorkflowCheckpoint): boolean {
  return Object.getOwnPropertyDescriptor(state, "steps")?.get !== undefined;
}

function differenceText(previous: unknown, next: unknown): string | undefined {
  return jsonText(differenceBetween(previous, next) ?? { o: {} });
}

/** A value's JSON, or undefined when it is past the engine's longest string. */
export function jsonText(value: unknown): string | undefined {
  try {
    return JSON.stringify(value as JsonValue) ?? "";
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}
