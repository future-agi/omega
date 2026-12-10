// `POST /studio/v1/threads/{threadId}/state` under omega serve: an update that names a checkpoint copies that checkpoint's
// state, so any checkpoint but the thread's head needs the front's thread-read decision before the update reads, plans or
// copies anything. The body is read once here and handed to the update unchanged.

import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import type { JsonValue } from "@omega/core";
import { parseStudioThreadStateUpdate } from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import type { StudioRouteContext } from "../routes/route.js";
import { threadIdOf } from "../routes/threads.js";
import { withoutReadDecision } from "../threads/run-start.js";
import { assertThreadWriteInScope } from "../threads/thread-stamp.js";
import { updateThreadState } from "./thread-state.js";

export async function updateThreadStateDecided(context: StudioRouteContext): Promise<void> {
  const { req, state } = context;
  const raw = await readBody(req, state.maxBodyBytes);
  let checkpointId: string | undefined;
  // A body Studio would refuse names no checkpoint here: the update refuses it exactly as before, from the same bytes.
  try { const named = parseStudioThreadStateUpdate(parseJsonBody(raw) as JsonValue).checkpointId; checkpointId = typeof named === "string" ? named : undefined; }
  catch { checkpointId = undefined; }
  const threadId = threadIdOf(context);
  const thread = await state.devStore.records.threads.get(threadId);
  // Once the body is in, a thread outside the front's owner filter is refused as a hidden one, before any checkpoint decision (SEED-1).
  assertThreadWriteInScope(context, threadId, thread?.metadata);
  // An unknown thread is the update's own 404.
  if (checkpointId !== undefined && thread !== undefined) {
    await withoutReadDecision(context, threadId, checkpointId, "Updating the state from this checkpoint");
  }
  await updateThreadState({ ...context, req: replayRequest(req, raw) });
}

/** The same request with its body already read: the bytes are handed on unchanged. */
export function replayRequest(req: IncomingMessage, raw: string): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(raw, "utf8")]), {
    headers: req.headers, rawHeaders: req.rawHeaders, method: req.method, url: req.url, socket: req.socket, httpVersion: req.httpVersion
  }) as unknown as IncomingMessage;
}
