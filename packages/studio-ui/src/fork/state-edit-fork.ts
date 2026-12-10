// A LangGraph bridge run's state edit as a fork (rsi's edited bridge forks): one concern, pure. Whether the entry view
// carries the capability flag, the rows a person edits (one per channel), what makes them ready to send, and the fork
// request they become: `patch.state` (one update per channel) and an `asNode`. The request field's name is one constant:
// the protocol's fork request does not carry it yet, so the request is typed here.

import { STUDIO_BRIDGE_STATE_EDIT_CONTINUE_FIELD, StudioClientError, type StudioCheckpoint, type StudioForkRequest, type StudioInfo, type StudioRunView } from "@omega/studio-protocol/client";
import { refusedOnAttempt } from "../connection/caller-may.js";
import { stopRefusalOf } from "../deployment/stop-state.js";
import { checkpointWriter } from "../run/checkpoint-writer.js";
import type { Json } from "../state/json-patch.js";
import { own } from "../util/shared-guards.js";

/** The fork request field that names the node the state update is written as. */
export const FORK_AS_NODE_FIELD = "asNode";
export type StateEditForkRequest = StudioForkRequest & { readonly asNode?: string };


/** Whether the entry, as the server reads it out, applies a state-edit fork natively (the flag is present). */
export function takesEditedFork(entry: unknown): boolean {
  const value = own(entry, STUDIO_BRIDGE_STATE_EDIT_CONTINUE_FIELD);
  return value !== undefined && value !== null && value !== false;
}

export interface StateRow {
  readonly key: number;
  readonly channel: string;
  /** The update as JSON text. */
  readonly text: string;
}

/** The state keys the checkpoint holds (its `values`' own keys), the channels a person can edit. */
export function channelsOf(checkpoint: StudioCheckpoint | undefined): readonly string[] {
  const values = own(checkpoint?.state, "values");
  return typeof values === "object" && values !== null && !Array.isArray(values) ? Object.keys(values) : [];
}

/** The channel's value in the checkpoint, or undefined when the checkpoint holds none. */
export function currentOf(checkpoint: StudioCheckpoint | undefined, channel: string): unknown {
  return own(own(checkpoint?.state, "values"), channel);
}

/** The first row: the first channel with its current value, or an empty channel to name. */
export function firstRow(checkpoint: StudioCheckpoint | undefined): StateRow {
  const [channel] = channelsOf(checkpoint);
  const values = own(checkpoint?.state, "values");
  return { key: 0, channel: channel ?? "", text: channel === undefined ? "null" : JSON.stringify(own(values, channel) ?? null, null, 2) };
}

/** The node that wrote the checkpoint (the one its parent scheduled next, run/checkpoint-writer.ts), else `fallback` (the node clicked). */
export function defaultAsNode(view: Pick<StudioRunView, "steps" | "checkpoints"> | undefined, checkpoint: StudioCheckpoint | undefined, fallback: string): string {
  const index = view === undefined || checkpoint === undefined ? -1 : view.checkpoints.findIndex((candidate) => candidate.id === checkpoint.id);
  const writer = view === undefined || index < 0 ? undefined : checkpointWriter(view, index, "messages");
  // The input checkpoint keeps the input node: an edit there is written as __start__, never as the node clicked.
  return writer === undefined ? fallback : writer;
}

export type StateEditResult =
  | { readonly ok: true; readonly state: readonly { readonly channel: string; readonly update: Json }[] }
  | { readonly ok: false; readonly problem: string };

/** The rows as state updates, or the one plain line that says what to fix first. */
export function stateUpdates(rows: readonly StateRow[]): StateEditResult {
  const seen = new Set<string>();
  const state: { channel: string; update: Json }[] = [];
  for (const row of rows) {
    const channel = row.channel.trim();
    if (channel === "") return { ok: false, problem: "Name the channel each update is for." };
    if (seen.has(channel)) return { ok: false, problem: `Each channel can be edited once: ${channel} is in two rows.` };
    seen.add(channel);
    try { state.push({ channel, update: JSON.parse(row.text) as Json }); } catch (error) {
      return { ok: false, problem: `The update for ${channel} isn't JSON yet: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return state.length === 0 ? { ok: false, problem: "Add at least one channel to edit." } : { ok: true, state };
}

export function stateEditRequest(
  checkpointId: string, state: readonly { readonly channel: string; readonly update: Json }[], asNode: string, reason: string
): StateEditForkRequest {
  return {
    checkpointId, patch: { state: state.map((item) => ({ channel: item.channel, update: item.update })) } as NonNullable<StudioForkRequest["patch"]>,
    [FORK_AS_NODE_FIELD]: asNode, ...(reason.trim() === "" ? {} : { reason: reason.trim() })
  };
}

/** A refused edited fork: a stopped deployment's refusal with its resume path, a 403 in the role's words (caller-may.ts), else the server's own words, whatever the code. */
export function stateEditRefusal(error: unknown, info?: StudioInfo): string {
  const stop = stopRefusalOf(error);
  if (stop !== undefined) return stop;
  const role = refusedOnAttempt(error, "run", info);
  if (role !== undefined) return role;
  if (error instanceof StudioClientError) return error.message;
  return `Something went wrong: ${error instanceof Error ? error.message : String(error)}`;
}
