// Where Studio has seen a node's code, for this omega dev's life: one concern. A save can leave a file that no longer
// parses (the case the editor exists to fix): the entry then stops loading, its graph is gone, and the scanner can no
// longer find the declaration whose brackets the save broke. So for each node Studio keeps what it learned while the
// code still made sense: the node's kind in the last graph that had it, the file its tool or agent was last found in,
// the file its last save went to, and the exact place of the node's code in each version of a file it read or wrote.
// A place is kept by the hash of that file and of the entry's module, so it is used only for exactly those bytes (where
// the scanner, given them, found it or would have): an edit made since, in either file, makes it unknown again. A save
// that replaced only the node's code moves that place exactly (placeAfterSave): the text before it and after it is
// unchanged, so the code is what lies between them. Nothing here reads or checks a file: the routes open every file
// through the guard each time.

import type { StudioSourceKind, StudioSourceRange } from "@omega/studio-protocol";
import { rangeOf } from "./locate.js";

/** The node's code in one version of a file. */
export interface StudioCodePlace {
  readonly kind: StudioSourceKind;
  readonly symbol: string | null;
  readonly range: StudioSourceRange;
}

interface NodeMemory {
  nodeKind: string | undefined;
  /** The real path of the file the node's tool or agent was last found in (it may be another file than the module). */
  file: string | undefined;
  /** The real path of the file Studio's last save for this node went to. */
  written: string | undefined;
  /** `<real path>\0<its hash>\0<the module's hash>` → the place, oldest first, at most PLACES_KEPT. */
  readonly places: Map<string, StudioCodePlace>;
}

/** A version of the file a place is in: its real path and hash, and the hash of the entry's module beside it. */
export interface StudioCodeFile {
  readonly real: string;
  readonly hash: string;
  readonly moduleHash: string;
}

const PLACES_KEPT = 32;

function placeKey(at: StudioCodeFile): string {
  return `${at.real}\u0000${at.hash}\u0000${at.moduleHash}`;
}

/** How much of the node's own code a place holds: its tool or agent, the step's call, the whole module. */
export function placeRank(kind: StudioSourceKind): number {
  return kind === "tool" || kind === "agent" ? 2 : kind === "step" ? 1 : 0;
}

export class StudioNodeCodeMemory {
  private readonly nodes = new Map<string, NodeMemory>();

  private of(entryId: string, nodeId: string): NodeMemory {
    const key = `${entryId}\u0000${nodeId}`;
    let memory = this.nodes.get(key);
    if (memory === undefined) { memory = { nodeKind: undefined, file: undefined, written: undefined, places: new Map() }; this.nodes.set(key, memory); }
    return memory;
  }

  /** The node is in the entry's graph now, with this kind. */
  sawNode(entryId: string, nodeId: string, nodeKind: string): void {
    this.of(entryId, nodeId).nodeKind = nodeKind;
  }

  /** The node's kind in the last graph that had it (an entry that stopped loading has none now). */
  nodeKind(entryId: string, nodeId: string): string | undefined {
    return this.nodes.get(`${entryId}\u0000${nodeId}`)?.nodeKind;
  }

  /** The node's code is at `place` in the file `at.real` while it has `at.hash` and the entry's module has `at.moduleHash`. */
  remember(entryId: string, nodeId: string, at: StudioCodeFile, place: StudioCodePlace): void {
    const memory = this.of(entryId, nodeId);
    if (placeRank(place.kind) === 2) memory.file = at.real;
    const key = placeKey(at);
    const known = memory.places.get(key);
    // A place that holds less of the node's code never replaces one that holds more of it in the same text.
    if (known !== undefined && placeRank(known.kind) > placeRank(place.kind)) return;
    memory.places.delete(key);
    memory.places.set(key, place);
    if (memory.places.size > PLACES_KEPT) memory.places.delete(memory.places.keys().next().value!);
  }

  /** Studio's save for this node went to `real` (what its undo puts back is that file's). */
  wrote(entryId: string, nodeId: string, real: string): void {
    this.of(entryId, nodeId).written = real;
  }

  /** The file the node's tool or agent was last found in. */
  file(entryId: string, nodeId: string): string | undefined {
    return this.nodes.get(`${entryId}\u0000${nodeId}`)?.file;
  }

  /** The file Studio's last save for this node went to. */
  written(entryId: string, nodeId: string): string | undefined {
    return this.nodes.get(`${entryId}\u0000${nodeId}`)?.written;
  }

  /** The node's code in the file `at.real` with exactly these bytes and this module, if Studio has seen them. */
  placeAt(entryId: string, nodeId: string, at: StudioCodeFile): StudioCodePlace | undefined {
    return this.nodes.get(`${entryId}\u0000${nodeId}`)?.places.get(placeKey(at));
  }
}

const memories = new WeakMap<object, StudioNodeCodeMemory>();

/** One memory per server (keyed by its store, which lives as long as the server and outlasts every reload). */
export function studioNodeCodeMemory(owner: object): StudioNodeCodeMemory {
  let memory = memories.get(owner);
  if (memory === undefined) { memory = new StudioNodeCodeMemory(); memories.set(owner, memory); }
  return memory;
}

/**
 * Where the node's code is after a save of `after` over `before`, when the save replaced only that code (the text before
 * the place and the text after it are unchanged, as when the page puts its editor's text back in the place it read):
 * the same start, and the end moved by what the save added or removed. Undefined when the save changed anything else.
 */
export function placeAfterSave(before: string, after: string, place: StudioCodePlace): StudioCodePlace | undefined {
  const { start, end } = place.range;
  const tail = before.length - end;
  if (after.length < start + tail || !after.startsWith(before.slice(0, start)) || !after.endsWith(before.slice(end))) return undefined;
  return { kind: place.kind, symbol: place.symbol, range: rangeOf(after, start, after.length - tail) };
}
