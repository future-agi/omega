// Pins the durable inbox block.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./durable-inbox-output.ts";

test("queued and refused, approved in between, covered on the next run", async () => {
  assert.deepEqual(await main(), [
    "run 1: deploy ok=false: Permission required; queued request <id>.",
    'queued: deploy {"version":"2.4.0"} status=pending permissions=deploy.prod',
    'run 2: deploy ok=true: {"version":"2.4.0","deployed":true}'
  ]);
});
