// The names the story calls an agent and its steps by: one concern. The agent's label once the server has said it,
// remembered for the page's life, so a workspace opened again (a new conversation's first turn remounts it) never says
// the agent's id while its entry is read again; before the first read, the id in words ("slow-steps" → "Slow steps").
//
// While an entry's file does not load, omega dev names the entry by its id and cannot read its graph. Every screen that
// names the entry (the header's crumb, the workspace and its turns, a chat, a task tree, a society, Home) then calls it,
// and the steps of its turns, by what was read while the file last loaded (keptEntryLabel, keptEntryGraph), so history
// never seems to change. A label omega dev declares for the broken entry (a manifest's `label`) is current, and wins.
// What is kept belongs to the key the server accepted (`epoch`) on one connection, as Home's memory does
// (home/home-memory.ts): a restart with a new key may serve another project, whose entries can have the same ids.
//
// A screen opened for an entry reads it again (app/hooks.ts useLoad is the screen's own), though the entry screen read it
// a moment before. Until that read lands, the workspace, a task tree and a society go by the page's last read of the
// entry (lastEntryRead): none names the entry by its id first, nor offers a Run, a try or a fork, or opens an input panel,
// that the read then takes back, nor shows them late.

import type { StudioEntry, StudioGraphDocument } from "@omega/studio-protocol/client";
import { activeAccount } from "../connection/account.js";

/** The labels the server gave, by account (the server's origin and the caller, connection/account.ts) and entry id: another account in this tab does not read them. */
const known = new Map<string, string>();
const knownKey = (entryId: string): string => `${activeAccount()}:${entryId}`;

/** An entry as read (`GET /entries/{id}` or Home's list): its label, and its load error when its file does not load. */
type EntryRead = Pick<StudioEntry, "label" | "loadError">;

interface Kept {
  readonly epoch: number;
  /** The label each entry had when its file last loaded. */
  readonly labels: Map<string, string>;
  /** The graph each entry had when it was last read. */
  readonly graphs: Map<string, StudioGraphDocument>;
  /** Each entry as this page last read it (`GET /entries/{id}` or Home's own list), its file loading or not. */
  readonly reads: Map<string, StudioEntry>;
}

const kept = new WeakMap<object, Kept>();

/** What is kept under this connection's accepted key; another key starts afresh. */
function keptUnder(connection: object, epoch: number): Kept {
  const held = kept.get(connection);
  if (held !== undefined && held.epoch === epoch) return held;
  const fresh: Kept = { epoch, labels: new Map(), graphs: new Map(), reads: new Map() };
  kept.set(connection, fresh);
  return fresh;
}

/**
 * The entry's name from a read: its label when its file loads (kept from then on), else as lookUpEntryLabel names it.
 * `connection` and `epoch` are the page's (useConnection). Undefined while the entry is still being read. The read itself
 * is kept as the entry's last (lastEntryRead).
 */
export function keptEntryLabel(connection: object, epoch: number, entryId: string, read: StudioEntry | undefined): string | undefined {
  if (read === undefined) return undefined;
  const held = keptUnder(connection, epoch);
  held.reads.set(entryId, read);
  if (read.loadError === null) {
    held.labels.set(entryId, read.label);
    if (read.label.trim() !== "") known.set(knownKey(entryId), read.label);
    return read.label;
  }
  return lookUpEntryLabel(connection, epoch, entryId, read);
}

/** The entry as this page last read it under this key (the entry screen's read, before the screen it opens reads it). */
export function lastEntryRead(connection: object, epoch: number, entryId: string): StudioEntry | undefined {
  return keptUnder(connection, epoch).reads.get(entryId);
}

/**
 * The entry's name from a read that keeps nothing, as Home names what it last read (its page-life snapshot, which can be
 * older than a name kept since). A label omega dev declared for a broken entry is its own; an entry it names by its id
 * (its file does not load), or one read while it loaded, is called by the newest good label kept, else its own. A kept
 * label is never older than the snapshot's: Home kept it when it read that snapshot, under the same key.
 */
export function lookUpEntryLabel(connection: object, epoch: number, entryId: string, read: EntryRead | undefined): string | undefined {
  if (read === undefined) return undefined;
  if (read.loadError !== null && read.label !== entryId) return read.label;
  return keptUnder(connection, epoch).labels.get(entryId) ?? read.label;
}

/** The graph a turn's steps are named by: the one read, else (it cannot be read now) the last one read for the entry. */
export function keptEntryGraph(connection: object, epoch: number, entryId: string, read: StudioGraphDocument | undefined): StudioGraphDocument | undefined {
  const graphs = keptUnder(connection, epoch).graphs;
  if (read !== undefined) {
    graphs.set(entryId, read);
    return read;
  }
  return graphs.get(entryId);
}

/** The agent's name now: the label read for it (remembered when given), else what this page last read, else its id in words. */
/** The label the server gave the entry, or undefined before it was read (no id-in-words guess). */
export function knownAgentName(entryId: string): string | undefined {
  return known.get(knownKey(entryId));
}

export function agentName(entryId: string, label: string | undefined): string {
  if (label !== undefined && label.trim() !== "") known.set(knownKey(entryId), label);
  return known.get(knownKey(entryId)) ?? humanize(entryId);
}

/**
 * "lookup_order" → "Lookup order", "sync-crm" → "Sync crm": an id in words, an agent's here and a step's in the story
 * (step-rows.ts). Here, not there, so a chunk that names an agent (the Subagents panel's card) does not load the story's rows.
 */
export function humanize(id: string): string {
  const words = id.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-.:]+/g, " ").trim().toLowerCase();
  return words === "" ? id : words[0]!.toUpperCase() + words.slice(1);
}
