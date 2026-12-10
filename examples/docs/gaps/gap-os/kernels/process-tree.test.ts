// The process tree under budget runs with no key and no network: the kernel, the SQLite snapshot
// store and the tree cascade are the real ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./process-tree.ts";

export const EXPECTED = [
  "draft: killed (budget): Budget costUsd exceeded: observed 0.4 > limit 0.25.",
  "stop request: research applied, draft skipped, review applied, lead applied",
  "tree after a reboot from SQLite:",
  "  lead (planner) stopped, $0.00",
  "    research (researcher) stopped, $0.10",
  "    draft (writer) killed, $0.40",
  "    review (reviewer) stopped, $0.05",
  "same tree as before the reboot: true"
];

test("a worker that breaks its budget is killed and the stopped tree survives a reboot", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.draft.status, "killed");
  assert.equal(result.draft.endReasonCategory, "budget");
  assert.deepEqual(result.before, result.after, "the rebooted kernel holds the same tree");
  assert.deepEqual(
    result.events.map((event) => event.type),
    ["spawned", "started", "spend_recorded", "pressure", "killed"],
    "the draft's whole event history came back from SQLite, in order"
  );
  const pressure = result.events.find((event) => event.type === "pressure");
  assert.deepEqual(pressure?.pressure, { dimension: "costUsd", limit: 0.25, observed: 0.4 });
  assert.deepEqual(
    result.cascade.map((step) => [step.id, step.outcome, step.status]),
    [
      ["research", "applied", "stopping"],
      ["draft", "skipped", "killed"],
      ["review", "applied", "stopping"],
      ["lead", "applied", "stopping"]
    ],
    "children are asked to stop before their parent; a dead child is reported, not skipped silently"
  );
});
