// --limit with --truncate cuts the content and the create line names the cut; --agent-ids attaches at creation; an --agent-id filter lists the blocks
// attached to that agent and the blocks attached to none; --writable unlocks and --read-only locks;
// --tags replaces the tag list; the actor flags are recorded on the operation; --id and --agent are
// aliases.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./flags.ts";

test("block flags", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, store } = await main();
  assert.ok(runs.every((run) => run.status === 0));
  const [brief, refunds] = store.blocks as Array<Record<string, unknown>>;
  assert.equal(brief?.content, "Plain words", "--limit 11");
  assert.match(runs[0]!.stdout, /; content cut to 11 of 25 characters \(limit 11\)$/m, "the create names the cut");
  assert.equal(brief?.ownerId, "ada");
  assert.deepEqual(brief?.agentIds, ["support-bot"], "writer-bot was detached with --id/--agent");
  assert.deepEqual(brief?.metadata, { source: "style-guide" });
  assert.equal(refunds?.content, "Escalate above 1000 USD.");
  assert.equal(refunds?.readOnly, true, "relocked by the second update");
  assert.deepEqual(refunds?.tags, ["policy", "refunds"]);

  assert.match(runs[3]!.stdout, /brief/);
  assert.match(runs[3]!.stdout, /refunds/, "a block attached to no agent is listed for every agent");
  assert.doesNotMatch(runs[4]!.stdout, /brief/, "not attached to billing-bot");

  const unlocked = store.operations.find((operation) => operation.kind === "block.update");
  assert.equal(unlocked?.actorAgentId, "ops-bot");
  assert.deepEqual(unlocked?.actorMetadata ?? unlocked?.metadata, { ticket: "OPS-9" });
});
