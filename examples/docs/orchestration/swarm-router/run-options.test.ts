// A session id is accepted by majority voting (the router passes empty history), an aborted signal
// rejects with its reason, and a blank task throws before any strategy runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./run-options.ts";

test("the run options", async () => {
  assert.deepEqual(await main(), {
    strategy: "majority-voting",
    decidedBy: "majority",
    aborted: "Cancelled by the user.",
    blank: "TypeError: Swarm router task must be a non-empty string."
  });
});
