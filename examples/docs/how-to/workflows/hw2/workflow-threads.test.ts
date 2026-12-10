// "Keep workflow state on a thread": runs on one thread add to the same state channel, two threads stay apart, the
// thread's state and history come back over a new connection, and a run stopped mid-way resumes from its last round.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SqliteWorkflowRunStore, createOmega, createWorkflowCheckpointer, tool, type AgentWorkflow } from "@omega/core";
import { addToOrder, main, readOrder } from "./workflow-threads.ts";

function tempDb(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-threads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "orders.sqlite");
}

test("step 2: runs on one thread add to the same order, and threads stay apart", async (t) => {
  const path = tempDb(t);
  const first = await addToOrder(path, "order-7", "tea");
  const second = await addToOrder(path, "order-7", "scones");
  const other = await addToOrder(path, "order-8", "coffee");
  assert.deepEqual(first.output, { lines: ["tea"] });
  assert.deepEqual(second.output, { lines: ["tea", "scones"] });
  assert.deepEqual(other.output, { lines: ["coffee"] });
});

test("step 3: the thread's state and history come back over a new connection", async (t) => {
  const path = tempDb(t);
  await addToOrder(path, "order-7", "tea");
  const second = await addToOrder(path, "order-7", "scones");
  const { lines, history } = await readOrder(path, "order-7");
  assert.deepEqual(lines, ["tea", "scones"]);
  assert.deepEqual(history.map((snapshot) => snapshot.checkpointId), [...second.checkpoints].reverse().slice(0, 3).map((c) => c.id));
  assert.ok(history.every((snapshot) => snapshot.runId === second.id));
  assert.equal((await readOrder(path, "order-9")).lines, undefined);
});

test("a run whose process stopped mid-way resumes from its last saved round", async (t) => {
  const path = tempDb(t);
  const calls: string[] = [];
  let stopped: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => { stopped = resolve; });
  const step = (name: string, stop: boolean) => tool({
    name, description: `Order step: ${name}.`, inputSchema: {},
    execute: () => {
      calls.push(name);
      if (!stop) return { ok: true };
      stopped();
      return new Promise<{ ok: boolean }>(() => undefined); // the process "dies" here: this run never returns
    }
  });
  const graph: AgentWorkflow = {
    id: "ship", name: "Ship", entryNodeIds: ["input"], outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "pack", kind: "tool", config: { tool: "pack", arguments: {} } },
      { id: "send", kind: "tool", config: { tool: "send", arguments: {} } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.send.content" } }
    ],
    edges: [
      { id: "input-pack", source: "input", target: "pack" },
      { id: "pack-send", source: "pack", target: "send" },
      { id: "send-final", source: "send", target: "final" }
    ]
  };
  const first = await SqliteWorkflowRunStore.open(path);
  t.after(() => first.close());
  void createOmega({ tools: [step("pack", false), step("send", true)] })
    .runWorkflow(graph, {}, { threadId: "order-7", checkpointer: createWorkflowCheckpointer({ store: first }) });
  await reached;

  const later = await SqliteWorkflowRunStore.open(path); // another process would open it the same way
  t.after(() => later.close());
  const resumed = await createOmega({ tools: [step("pack", false), step("send", false)] })
    .runWorkflow(graph, {}, { threadId: "order-7", checkpointer: createWorkflowCheckpointer({ store: later }) });
  assert.equal(resumed.status, "succeeded");
  assert.deepEqual(calls, ["pack", "send", "send"], "the pack step ran once");
});

test("main prints both orders", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main(tempDb(t));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['order-7: ["tea","scones"]'],
    ['order-8: ["coffee"]']
  ]);
});
