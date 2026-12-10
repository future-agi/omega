// The error codes, task ids and attempts of definition, preflight and run failures. No model call is
// made: the app's agent uses the built-in echo model and every kickoff here fails first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./errors.ts";

test("crew errors carry a code, a task id and an attempt", async () => {
  assert.deepEqual(await main(), {
    forwardContext: "invalid_definition draft#0",
    tooManyRetries: "invalid_definition draft#0",
    longDescription: "limit_exceeded draft#0",
    unknownPlaceholder: "invalid_input draft#0",
    aborted: "cancelled draft#0",
    unknownAgent: "run_failed draft#1"
  });
});
