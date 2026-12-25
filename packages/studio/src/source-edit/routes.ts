// A node's own code, read and written from the page (`source-edit`): one route module. Beyond the token and the Host and
// Origin checks every request passes, these answer only on `omega dev` with its worker, never on `omega serve`, whose front
// asks this server over loopback for whoever holds the serve token (the project's files are on
// this machine), only to a request from this machine (loopback), and only to this server's own page (no Origin, or
// this server's own): a page that frames Studio and was handed its key still cannot change code. The file is always
// the one the entry's module leads to (node-file.ts, locate.ts), inside the project (guard.ts); the browser never names
// a path. Undo goes to the file Studio's last save for the node went to, so a save that broke the entry (its graph is
// gone) is still one Undo away.
// A save writes only while the file still has the hash it was read with (checked and written in one turn per file, so
// two saves from one read never both land), never over a read-only file (guard.ts), keeping a CRLF file's line endings
// (write.ts), and nothing is executed here: omega dev's watcher reloads the worker on the renamed file, exactly as for a
// save in an editor. Each write leaves a receipt (receipts/write-receipts.ts) in the run record. A file-system failure
// is answered in words that name the file by its path in the project, never by where it is on this machine
// (studioSourceFailure).

import {
  diffStudioSourceLines, parseStudioSourceSaveRequest, parseStudioSourceUndoRequest, StudioProtocolError, STUDIO_SOURCE_LIMIT_BYTES,
  type StudioNodeSource, type StudioSourceSaved
} from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { assertStudioSourceWritable, guardStudioSource, studioSourceFailure } from "./guard.js";
import { placeAfterSave, studioNodeCodeMemory } from "./memory.js";
import { assertNotServed, assertOmegaDev, entryOf, nodeFile, nodeOf } from "./node-file.js";
import { readStudioSource, studioSourceHash, studioSourceTurn, studioSourceUndo, withFileLineEndings, writeStudioSourceAtomically } from "./write.js";

/** A save carries the whole file as a JSON string (escaping can double it), so its body may be larger than other writes'. */
const SAVE_BODY_BYTES = 2 * STUDIO_SOURCE_LIMIT_BYTES + 4_096;
const LOOPBACK = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

/** Throws unless the request comes from this machine and from Studio's own page (checked before anything is read). */
export function assertStudioSourceRequest(context: StudioRouteContext): void {
  const { req } = context;
  const remote = req.socket?.remoteAddress ?? "";
  if (!LOOPBACK.test(remote)) throw new StudioProtocolError("host_forbidden", "Code is edited only from this machine.", 403);
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  const own = Object.hasOwn(req.headers, "host") && typeof req.headers.host === "string" ? `http://${req.headers.host}` : undefined;
  if (origin !== undefined && origin !== own) {
    throw new StudioProtocolError("origin_forbidden", "Code is edited only from Studio's own page, never from a page that frames it.", 403);
  }
}

async function getSource(context: StudioRouteContext): Promise<void> {
  assertStudioSourceRequest(context);
  const node = nodeOf(context);
  const { located, guarded } = await nodeFile(context, node);
  const { content, hash } = await readStudioSource(guarded.real);
  const answer: StudioNodeSource = {
    entryId: node.entryId, nodeId: node.nodeId,
    file: guarded.relative, language: /\.(ts|tsx|mts|cts)$/.test(guarded.real) ? "typescript" : "javascript", content, hash,
    kind: located.kind, symbol: located.symbol, range: content === located.content ? located.range : null,
    undo: studioSourceUndo(context.state.devStore).view(guarded.real, hash)
  };
  context.reply.json(200, answer);
}

async function saveSource(context: StudioRouteContext): Promise<void> {
  assertStudioSourceRequest(context);
  const node = nodeOf(context);
  const request = parseStudioSourceSaveRequest(parseJsonBody(await readBody(context.req, Math.max(context.state.maxBodyBytes, SAVE_BODY_BYTES))));
  const { located, guarded, module } = await nodeFile(context, node);
  assertStudioSourceWritable(guarded);
  const undo = studioSourceUndo(context.state.devStore);
  const memory = studioNodeCodeMemory(context.state.devStore);
  // The hash check and the write it relies on take one turn: no other Studio write of this file runs in between.
  const answer = await studioSourceTurn(context.state.devStore, guarded.real, async () => {
    const now = await readStudioSource(guarded.real);
    if (now.hash !== request.baseHash) {
      throw new StudioProtocolError("source_changed", `${guarded.relative} changed since Studio read it; read it again to edit what is there now.`, 409,
        { file: guarded.relative, hash: now.hash });
    }
    const content = withFileLineEndings(now.content, request.content);
    if (content === now.content) return saved(guarded.relative, now.hash, now.hash, { added: 0, removed: 0 }, undo.view(guarded.real, now.hash));
    const hash = await writeStudioSourceAtomically(guarded.real, content, guarded.mode);
    undo.push(guarded.real, { before: now.content, hash, savedAt: new Date().toISOString() });
    memory.wrote(node.entryId, node.nodeId, guarded.real);
    // Where the node's code is in what was written, known exactly even when it no longer parses (memory.ts).
    const place = located.range === null || located.content !== now.content ? undefined
      : placeAfterSave(now.content, content, { kind: located.kind, symbol: located.symbol, range: located.range });
    if (place !== undefined) {
      memory.remember(node.entryId, node.nodeId, { real: guarded.real, hash, moduleHash: module.real === guarded.real ? hash : module.hash }, place);
    }
    const { added, removed } = diffStudioSourceLines(now.content, content);
    return saved(guarded.relative, hash, now.hash, { added, removed }, undo.view(guarded.real, hash));
  });
  context.reply.json(200, answer);
}

/**
 * Undo puts back what Studio's last save for this node replaced, in the file that save went to (opened through the
 * guard again, as it is now): it needs neither the entry's graph nor code that parses, so a save that broke the entry
 * is always one Undo away. With no save of this node remembered, the node's file is found as for a read.
 */
async function undoSource(context: StudioRouteContext): Promise<void> {
  assertStudioSourceRequest(context);
  const { entryId, nodeId } = entryOf(context);
  const request = parseStudioSourceUndoRequest(parseJsonBody(await readBody(context.req, context.state.maxBodyBytes)));
  assertOmegaDev(context);
  const written = studioNodeCodeMemory(context.state.devStore).written(entryId, nodeId);
  const guarded = written !== undefined ? await guardStudioSource(context.state.project.root, written) : (await nodeFile(context, nodeOf(context))).guarded;
  assertStudioSourceWritable(guarded);
  const undo = studioSourceUndo(context.state.devStore);
  const answer = await studioSourceTurn(context.state.devStore, guarded.real, async () => {
    const now = await readStudioSource(guarded.real);
    const step = undo.top(guarded.real, now.hash);
    if (step === undefined || now.hash !== request.hash) {
      const why = undo.newest(guarded.real) === undefined ? `Studio has not changed ${guarded.relative} since omega dev started, so there is nothing to undo`
        : `${guarded.relative} changed since Studio wrote it, so undo would overwrite that change; edit it in your editor instead`;
      throw new StudioProtocolError("source_changed", `${why}.`, 409, { file: guarded.relative, hash: now.hash });
    }
    const hash = await writeStudioSourceAtomically(guarded.real, step.before, guarded.mode);
    undo.pop(guarded.real);
    const { added, removed } = diffStudioSourceLines(now.content, step.before);
    return saved(guarded.relative, hash, now.hash, { added, removed }, undo.view(guarded.real, studioSourceHash(Buffer.from(step.before, "utf8"))));
  });
  context.reply.json(200, answer);
}

function saved(file: string, hash: string, previousHash: string, changes: StudioSourceSaved["changes"], undo: StudioSourceSaved["undo"]): StudioSourceSaved {
  return { file, hash, previousHash, changes, undo };
}

const PATH = "/studio/v1/entries/{entryId}/nodes/{nodeId}/source";

/** A handler of omega dev alone, whose file-system failures reach the page in words (guard.ts), with no path of this machine in them. */
function inWords(handle: (context: StudioRouteContext) => Promise<void>): (context: StudioRouteContext) => Promise<void> {
  return async (context) => {
    try { assertNotServed(context); await handle(context); } catch (error) { throw await studioSourceFailure(context.state.project.root, error); }
  };
}

export const sourceEditRoutes: readonly StudioRoute[] = [
  { method: "GET", path: PATH, group: "api", operationId: "getNodeSource", handle: inWords(getSource) },
  { method: "PUT", path: PATH, group: "api", operationId: "saveNodeSource", handle: inWords(saveSource) },
  { method: "POST", path: `${PATH}/undo`, group: "api", operationId: "undoNodeSource", handle: inWords(undoSource) }
];
