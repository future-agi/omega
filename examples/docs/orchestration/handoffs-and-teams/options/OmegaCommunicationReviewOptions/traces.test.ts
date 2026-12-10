// The review reads the traces the source and the options name (all of the sink's traces when none is
// named), cut to maxEvents; limitItems shortens the items a review returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./traces.ts";
import { appWithTwoTeamRuns } from "./team-trace.ts";

test("which events a review reads", async () => {
  assert.deepEqual(await main(), {
    oneTrace: 8,
    bothTraces: 16,
    listed: 16,
    everything: 16,
    firstThree: 0,
    limitItems: 1
  });
});

test("the shared app holds two distinct traces", async () => {
  const { traceIds } = await appWithTwoTeamRuns();
  assert.notEqual(traceIds[0], traceIds[1]);
});
