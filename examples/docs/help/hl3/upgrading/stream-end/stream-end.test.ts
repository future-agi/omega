// The upgrade pair for stream integrity: a recorded stream must end as the vendor ends one. before.ts records the
// text alone; after.ts adds Groq's finish_reason and [DONE]. Both install an unmarked stand-in for globalThis.fetch
// and build the provider with no `fetch`: the provider calls the global fetch it was built on, as it always did, so
// the stand-in answers in-process and nothing leaves the process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

const ANSWER = "Order A-1042 ships today.";

test("before.ts: a recorded stream with no end fails the call with MODEL_STREAM_INTERRUPTED", async () => {
  await assert.rejects(before(ANSWER), (error: unknown) => {
    assert.equal((error as { code?: unknown }).code, "MODEL_STREAM_INTERRUPTED");
    return true;
  });
});

test("after.ts: the stream ends as Groq ends one, and the unmarked stand-in's answer comes back", async () => {
  assert.equal(await after(ANSWER), ANSWER);
});
