// Every field narrows the list; participantId and role may match different participants of one
// session; limit keeps the last n in creation order, and 0 keeps none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./filter.ts";

test("what each session filter field keeps", async () => {
  assert.deepEqual(await main(), {
    "no filter": "upload, docs, release",
    "status open": "upload, release",
    "participantId agent:worker": "upload, release",
    "role reviewer": "docs, release",
    "participantId worker + role reviewer": "release",
    "conversationId conv-1": "upload, docs",
    "taskId task-2": "docs",
    "traceId trace-1": "upload",
    "limit 2": "docs, release",
    "limit 0": "(none)"
  });
});
