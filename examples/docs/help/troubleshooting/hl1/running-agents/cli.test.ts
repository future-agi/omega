// The CLI entries on the running-agents page.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli.ts";

test("an undeclared tool: validate warns and exits 0, run is blocked, a declaration unblocks it", async () => {
  const { transcript, runs } = await main("contract-tool");
  assert.deepEqual(runs.map((run) => run.status), [0, 1, 0]);
  assert.match(transcript, /Warning: the spec is valid but 1 capability declaration\(s\) resolve to nothing/);
  assert.match(transcript, /Agent contract blocked:\n\$\.tools\[0\]: No tool is registered for 'search_docs'\.\nNext: declare these tools in omega\.capabilities\.json [^\n]+\n\(exit status 1\)/);
  assert.match(transcript, /Echo: How do I install Omega\?$/m);
});

test("with no --spec, omega run reads omega.agent.json from the working directory", async () => {
  const { transcript, runs } = await main("no-spec");
  assert.equal(runs[0]?.status, 1);
  assert.match(transcript, /omega run: cannot read the agent spec omega\.agent\.json: no such file\. Pass --spec <file> \(default omega\.agent\.json\)\. This folder has no agent project\. To create one, type: omega init my-agent\. To chat without one, type: omega chat\n\(exit status 1\)$/);
});

test("a worker with nothing queued stops at once: exit 0, or 1 with --fail-on-idle", async () => {
  const { transcript, runs } = await main("worker");
  assert.deepEqual(runs.map((run) => run.status), [0, 1]);
  assert.match(transcript, /Dispatched: 0\nStopped: idle[\s\S]*Exit 0: No run was available to drain\./);
  assert.match(transcript, /Exit 1: No run was available to drain \(--fail-on-idle\)\.\n\(exit status 1\)$/);
});
