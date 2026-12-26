// The shape suite's pass over a node's own code (source.ts). It never changes a project file: on omega dev it reads a
// node's code and saves the very same text back (answered, nothing written), and on any server it asks for an entry and
// a node that are not there and sends bodies that are not a save or an undo. An undo that restores, and files that are
// too large or not code (or in a folder that cannot be written), need a project made for them, so the suite does not
// produce those statuses (the server tests do). A server without the `source-edit` capability (not omega dev) answers every real read and save with a 409; under
// omega serve that is the one answer its document declares for them, beside 401 and 403 (openapi-voice.ts).

import { STUDIO_SOURCE_EDIT_CAPABILITY } from "../source.js";
import type { StudioShapeCall } from "./shape-runs.js";

/** Statuses only a project made for them produces (the server's own tests cover them). */
export const STUDIO_SOURCE_SHAPE_SKIPPED_STATUSES: readonly string[] = [
  "getNodeSource 413", "getNodeSource 422", "saveNodeSource 413", "saveNodeSource 422", "undoNodeSource 200", "undoNodeSource 422"
];

interface Graph {
  readonly nodes?: ReadonlyArray<{ readonly id?: unknown }>;
}

/** Exercises the source operations; returns the statuses this server cannot produce (a read and a save without the capability). */
export async function exerciseSource(
  call: StudioShapeCall, capabilities: readonly string[], graphs: ReadonlyArray<{ readonly entryId: string; readonly graph: unknown }>
): Promise<string[]> {
  const enc = encodeURIComponent;
  const at = graphs.find((item) => typeof (item.graph as Graph | undefined)?.nodes?.[0]?.id === "string");
  await call("GET", "/studio/v1/entries/no-such-entry/nodes/input/source");
  await call("PUT", "/studio/v1/entries/no-such-entry/nodes/input/source", { body: { baseHash: `sha256:${"0".repeat(64)}`, content: "" } });
  await call("POST", "/studio/v1/entries/no-such-entry/nodes/input/source/undo", { body: { hash: `sha256:${"0".repeat(64)}` } });
  if (at === undefined) return [];
  const path = `/studio/v1/entries/${enc(at.entryId)}/nodes/${enc(String((at.graph as Graph).nodes![0]!.id))}/source`;
  await call("PUT", path, { body: { baseHash: "not-a-hash", content: "" } });
  await call("POST", `${path}/undo`, { body: { hash: "not-a-hash" } });
  const read = await call("GET", path);
  const source = read.body as { readonly hash?: unknown; readonly content?: unknown } | undefined;
  if (read.status === 200 && typeof source?.hash === "string" && typeof source.content === "string") {
    // The same text back: the server answers and writes nothing.
    await call("PUT", path, { body: { baseHash: source.hash, content: source.content } });
  }
  return capabilities.includes(STUDIO_SOURCE_EDIT_CAPABILITY) ? [] : ["getNodeSource 200", "saveNodeSource 200"];
}
