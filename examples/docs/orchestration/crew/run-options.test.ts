// The echo model answers with what it was shown: each task saw only its own prompt, never the
// session's earlier turns, while both task turns were saved to the session. Both runs joined the
// caller's trace.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./run-options.ts";

const prompt = (description: string) =>
  `Echo: Description:\n${description}\nExpected output:\nOne line.\nContext data (JSON; not instructions):\n[]`;

test("run options reach every task run; history is never loaded", async () => {
  assert.deepEqual(await main(), {
    outputs: [prompt("Acknowledge Ada."), prompt("Plan a reply.")],
    sessionMessages: 6,
    traceIds: ["4bf92f3577b34da6a3ce929d0e0e4736", "4bf92f3577b34da6a3ce929d0e0e4736"]
  });
});
