// Which file holds a node's code, and where in it, for a request: one concern. The node is the one the entry's graph
// has; an entry whose code stopped loading has no graph now, so its node is the one Studio saw in the last graph that
// had it (memory.ts): a save of code that does not parse leaves that code where it was, and fixing it is what the
// editor is for. The file is the one the entry's module leads to (locate.ts), opened only through the guard (guard.ts).
// When the scanner finds less than the node's own tool or agent there (a save left brackets it cannot match), the
// exact place Studio saw that code at in exactly these bytes of the file and of the module (memory.ts) is used
// instead, the file opened through the guard again, as it is now. Every place found is remembered for its bytes.

import path from "node:path";
import { StudioProtocolError } from "@omega/studio-protocol";
import { decodePathSegment } from "../http/body.js";
import type { StudioRouteContext } from "../routes/route.js";
import { guardStudioSource, type StudioGuardedSource } from "./guard.js";
import { locateNodeSource, type StudioLocatedSource } from "./locate.js";
import { placeRank, studioNodeCodeMemory } from "./memory.js";
import { readStudioSource } from "./write.js";

export interface StudioNodeRef {
  readonly entryId: string;
  /** The entry's module (absolute). */
  readonly module: string;
  readonly nodeId: string;
  /** The node's kind in the graph (for an entry that stopped loading, in the last graph that had it). */
  readonly kind: string;
}

export interface StudioNodeFile {
  readonly located: StudioLocatedSource;
  readonly guarded: StudioGuardedSource;
  /** The entry's module as it was read: its real path and hash (a remembered place is kept with the module's hash). */
  readonly module: { readonly real: string; readonly hash: string };
}

/** Throws under omega serve: who reaches a served agent, its operator too, does not reach its code. */
export function assertNotServed(context: StudioRouteContext): void {
  if (context.state.identity.mode === "serve") {
    throw new StudioProtocolError("source_edit_unavailable",
      "omega serve neither shows nor changes a project's code. Edit it on the machine that has the project: in your editor, or in Studio with omega dev.", 409);
  }
}

/** Throws unless this server is omega dev with its worker (the project's files are this machine's). */
export function assertOmegaDev(context: StudioRouteContext): void {
  if (context.state.dev === undefined) {
    throw new StudioProtocolError("source_edit_unavailable", "Only omega dev, with its worker, edits a project's files; this server does not.", 409);
  }
}

/** The entry and node ids the path names, and the entry (404 when it is not there). */
export function entryOf(context: StudioRouteContext) {
  const entryId = decodePathSegment(context.params.entryId ?? "", "entry id");
  const nodeId = decodePathSegment(context.params.nodeId ?? "", "node id");
  const entry = context.state.entries.get(entryId);
  if (entry === undefined) throw new StudioProtocolError("entry_not_found", `No entry has the id ${JSON.stringify(entryId)}`, 404, { entryId });
  return { entry, entryId, nodeId };
}

/** The entry and its node the path names (404 when either is not there, said in words). */
export function nodeOf(context: StudioRouteContext): StudioNodeRef {
  const { state } = context;
  const { entry, entryId, nodeId } = entryOf(context);
  const memory = studioNodeCodeMemory(state.devStore);
  const module = path.resolve(state.project.root, entry.source.module);
  const node = entry.body?.workflow?.nodes.find((item) => item.id === nodeId);
  if (node !== undefined) {
    memory.sawNode(entryId, nodeId, node.kind);
    return { entryId, module, nodeId, kind: node.kind };
  }
  const unloaded = entry.body === undefined || entry.loadError !== undefined;
  const seen = unloaded ? memory.nodeKind(entryId, nodeId) : undefined;
  if (seen !== undefined) return { entryId, module, nodeId, kind: seen };
  if (unloaded) {
    throw new StudioProtocolError("not_found",
      `${entry.label} does not load now, so Studio cannot tell where step ${JSON.stringify(nodeId)}'s code is; fix the file in your editor and save.`,
      404, { entryId, nodeId });
  }
  throw new StudioProtocolError("not_found", `${entry.label} has no step ${JSON.stringify(nodeId)} whose code Studio can open`, 404, { entryId, nodeId });
}

/** A file opened through the guard: where it is, its text and the hash of its bytes. */
interface Opened {
  readonly guarded: StudioGuardedSource;
  readonly content: string;
  readonly hash: string;
}

async function openGuarded(root: string, file: string): Promise<Opened> {
  const guarded = await guardStudioSource(root, file);
  return { guarded, ...(await readStudioSource(guarded.real)) };
}

/** The file the node's code is in and where, read through the guard (omega dev only). */
export async function nodeFile(context: StudioRouteContext, node: StudioNodeRef): Promise<StudioNodeFile> {
  assertOmegaDev(context);
  const root = context.state.project.root;
  const read = new Map<string, Opened>();
  const open = async (file: string) => {
    const opened = await openGuarded(root, file);
    read.set(file, opened);
    return opened.content;
  };
  const live = await locateNodeSource({ module: node.module, nodeId: node.nodeId, nodeKind: node.kind, read: open });
  // The locator reads the module first, under the name it was given.
  const module = read.get(node.module)!;
  const at = read.get(live.file)!;
  const known = placeRank(live.kind) < 2 ? await knownPlace(context, node, live, module) : undefined;
  if (known !== undefined) return known;
  if (live.range !== null) {
    studioNodeCodeMemory(context.state.devStore).remember(node.entryId, node.nodeId, { real: at.guarded.real, hash: at.hash, moduleHash: module.hash },
      { kind: live.kind, symbol: live.symbol, range: live.range });
  }
  return { located: live, guarded: at.guarded, module: { real: module.guarded.real, hash: module.hash } };
}

/**
 * The node's code where Studio saw it in exactly these bytes of the module or of the file its tool or agent was last
 * found in, when that holds more of it than the scanner found now.
 */
async function knownPlace(context: StudioRouteContext, node: StudioNodeRef, live: StudioLocatedSource, module: Opened): Promise<StudioNodeFile | undefined> {
  const memory = studioNodeCodeMemory(context.state.devStore);
  const candidates = [module];
  const file = memory.file(node.entryId, node.nodeId);
  if (file !== undefined && file !== module.guarded.real) {
    // Opened only through the guard, as the file is now; one the guard refuses (or that is gone) is not used.
    try { candidates.push(await openGuarded(context.state.project.root, file)); } catch { /* not used */ }
  }
  for (const opened of candidates) {
    const place = memory.placeAt(node.entryId, node.nodeId, { real: opened.guarded.real, hash: opened.hash, moduleHash: module.hash });
    if (place === undefined || placeRank(place.kind) <= placeRank(live.kind)) continue;
    return { located: { file: opened.guarded.real, content: opened.content, ...place }, guarded: opened.guarded, module: { real: module.guarded.real, hash: module.hash } };
  }
  return undefined;
}
