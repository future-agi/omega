// "Fork a run from a checkpoint": the fork reuses the steps before its checkpoint, sees the new input
// after it, and leaves the original run as it was; the CLI's resume, by contrast, rewinds in place.
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  AgentWorkflowRunner,
  FileWorkflowRunStore,
  InMemoryWorkflowRunStore,
  agent,
  createOmega,
  createProviderFromModel,
  workflowRunCheckpoint,
  workflowRunContinuations
} from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { omega, tempDir } from "../plumbing.ts";
import { FORMAL, FRIENDLY, fixture } from "./check.ts";
import { answer, checkpointBefore, fork, lookupOrder, main, reply, writer } from "./reply.ts";
import { orderLookups } from "./services.ts";

test("step 4: the fork reuses the lookup, drafts with the new tone, and leaves the original alone", async () => {
  const store = new InMemoryWorkflowRunStore();
  const before = orderLookups();
  const { result: [original, forked], requests } = await withReplay(fixture, async () => {
    const first = await answer({ orderId: "A-1042", tone: "formal" }, store);
    return [first, await fork(first, "draft", { tone: "friendly" }, store)] as const;
  });

  assert.equal(orderLookups() - before, 1, "the fork did not look the order up again");
  assert.equal(requests[1]!.view.messages.at(-1)!.text, "Tone: friendly. Order A-1042 is delayed until 4 October.");
  assert.equal(forked.run.output, FRIENDLY);
  assert.notEqual(forked.id, original.id);
  assert.deepEqual(forked.metadata, { forkOf: original.id, forkedAt: forked.run.checkpoints[0]!.id });
  assert.deepEqual(forked.run.steps.map((s) => [s.nodeId, s.superstep]), [["input", 0], ["lookup", 1], ["draft", 2], ["final", 3]]);
  assert.deepEqual((forked.input.input as { tone: string }).tone, "friendly");
  // The original record is untouched: same output, input and number of checkpoints.
  const stored = (await store.get(original.id))!;
  assert.equal(stored.run.output, FORMAL);
  assert.equal((stored.input.input as { tone: string }).tone, "formal");
  assert.equal(stored.run.checkpoints.length, 5);
  assert.equal((await store.list()).length, 2);
});

test("step 3: checkpoints resolve by id on a succeeded run; 'latest' refuses; an unknown step throws", async () => {
  const store = new InMemoryWorkflowRunStore();
  const { result: original } = await withReplay({ exchanges: [fixture.exchanges[0]!] }, () =>
    answer({ orderId: "A-1042", tone: "formal" }, store));
  const checkpoint = checkpointBefore(original, "draft");
  assert.equal(checkpoint.phase, "after_superstep");
  assert.deepEqual(checkpoint.completedNodeIds, ["input", "lookup"]);
  assert.deepEqual((checkpoint.state.nodes as Record<string, { content: unknown }>).lookup!.content, { orderId: "A-1042", status: "delayed until 4 October" });
  assert.throws(() => workflowRunCheckpoint(original, "latest"), /already succeeded; there is nothing to resume/);
  assert.throws(() => checkpointBefore(original, "publish"), /runs publish next/);
});

test("variation: fork into a new version of the writer, with the same step ids", async () => {
  const store = new InMemoryWorkflowRunStore();
  const shorter = agent({ ...{ name: "Reply writer", model: MODELS.openai, tools: [] }, instructions: "Reply in under ten words." });
  const exchanges = [fixture.exchanges[0]!, replyExchange(MODELS.openai, { id: "03", text: "Order A-1042 arrives 4 October." }, {
    system: "Reply in under ten words."
  })];
  const { result: forked } = await withReplay({ exchanges }, async () => {
    const original = await answer({ orderId: "A-1042", tone: "formal" }, store);
    const app = createOmega({ providers: [createProviderFromModel(MODELS.openai)], tools: [lookupOrder] });
    const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents: [shorter.spec] });
    return runner.resume(original.workflow, original.input, { checkpoint: checkpointBefore(original, "draft") });
  });
  assert.equal(shorter.spec.id, writer.spec.id);
  assert.equal(forked.output, "Order A-1042 arrives 4 October.");
});

test("the CLI's resume --checkpoint rewinds the stored run in place instead of forking it", async (t) => {
  const dir = tempDir("omega-howto-fork-cli-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new FileWorkflowRunStore(join(dir, ".omega/workflow-runs.json"));
  const { result: original } = await withReplay({ exchanges: [fixture.exchanges[0]!] }, () =>
    answer({ orderId: "A-1042", tone: "formal" }, store));
  // The CLI has none of your code: give it the writer as a spec on its keyless echo provider.
  writeFileSync(join(dir, "writer.json"), JSON.stringify({ ...writer.spec, model: "echo" }));
  const checkpoint = checkpointBefore(original, "draft");
  const args = ["workflow", "resume", original.id, "--checkpoint", checkpoint.id, "--spec", "writer.json"];
  // The CLI needs every tool the run's steps name, even one that finished before the checkpoint.
  const refused = omega(dir, args);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Tool lookup_order is not available to the CLI, which cannot run tools defined in your own code\./);
  assert.equal((await store.get(original.id))!.updatedAt, original.updatedAt, "the refusal leaves the run as it was");
  // Declared in omega.capabilities.json next to the spec, the tool is a stub. `lookup` is before the checkpoint, so it does not run.
  writeFileSync(join(dir, "omega.capabilities.json"), JSON.stringify({ tools: [{ name: "lookup_order" }] }));
  const resumed = omega(dir, args);
  assert.equal(resumed.status, 0, resumed.stderr);

  const records = await store.list();
  assert.equal(records.length, 1, "no second record");
  assert.equal(records[0]!.id, original.id);
  assert.match(String(records[0]!.run.output), /^Echo: Tone: formal\. Order A-1042 is delayed until 4 October\.$/);
  assert.equal(workflowRunContinuations(records[0]!).length, 1, "the rewind is recorded as a continuation");
});

test("main answers and forks one ticket", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay(fixture, () => main(new InMemoryWorkflowRunStore()));
  assert.equal(result.friendly.run.output, FRIENDLY);
  assert.deepEqual(reply.workflow.nodes.map((node) => node.id), ["input", "lookup", "draft", "final"]);
});
