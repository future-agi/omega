// "Drive a tree until it is done": the scripted model plays every member, and the test checks what the
// real chat did: `--until-done` printed a record per node state change and per step, ended "not done"
// while the coder's work waited for merge review and named the command that continues, the reviewer
// read the coder's NOTE.md from a read-only checkout of that work, and after the merge the drive ended
// "done". The second test stops a run with its time budget: it says not done, and never done.
import assert from "node:assert/strict";
import { test } from "node:test";
import { at, type ChatRecord } from "./chat-driver.ts";
import { NOTE, describe, main, sessionLines } from "./until-done.ts";

const progress = (records: readonly ChatRecord[], kind: string) =>
  records.flatMap((record) => {
    const event = record["taskTreeProgress"] as Record<string, unknown> | undefined;
    return event?.["kind"] === kind ? [event] : [];
  });

test("--until-done drives the tree as far as it can go, then says exactly what is left", async () => {
  const run = await main();
  assert.deepEqual(run.rules, [
    "planner",
    "coder writes NOTE.md",
    "coder reports",
    "reviewer reads NOTE.md",
    "reviewer reports",
    "coordinator sums up",
    "main agent applies the merge",
    "main agent reports the merge"
  ]);

  const [, runLine, tasksLine, , driveLine] = run.transcript;
  const outcome = at(runLine!.records[runLine!.records.length - 1], "taskTree") as Record<string, unknown>;
  assert.equal(outcome["done"], false);
  assert.equal(outcome["stopReason"], "merge_pending");
  assert.equal(outcome["continueCommand"], "/merge-task bg-1, then /task-tree drive --until-done");
  // One record per node state change: each node's last change is to its final state.
  const changes = progress(runLine!.records, "node").map((event) => [at(event, "node.id"), event["from"], at(event, "node.state")]);
  assert.deepEqual(changes.filter(([id]) => id === "check").at(-1), ["check", "running", "done"]);
  assert.deepEqual(changes.filter(([id]) => id === "final").at(-1), ["final", "ready", "done"]);
  assert.equal(changes.filter(([id]) => id === "draft").at(-1)?.[2], "merge_pending");

  // The reviewer ran read-only, on a checkout of the coder's work: it read the file the coder had not merged.
  const tasks = at(tasksLine!.records[0], "tasks") as { id: string; agent: string; result?: string; artifact?: { scope?: string } }[];
  const check = tasks.find((task) => task.id === "bg-2")!;
  assert.equal(check.agent, "researcher");
  assert.equal(check.artifact?.scope, "read-only");
  assert.match(check.result ?? "", /NOTE\.md names `npm test`/);

  const finalOutcome = at(driveLine!.records[driveLine!.records.length - 1], "taskTree") as Record<string, unknown>;
  assert.equal(finalOutcome["done"], true);
  assert.equal(finalOutcome["continueCommand"], undefined);
  assert.equal(run.note, NOTE, "the merge put NOTE.md in the project");

  assert.deepEqual(describe(run), [
    "/task-tree run --until-done:",
    "  step 1: planned 3 nodes and dispatched the first wave",
    "  step 2: started check (background)",
    "  step 3: ran final (direct)",
    "  not done (merge_pending): 2 of 3 nodes done",
    "  merge: draft -> /merge-task bg-1",
    "  continue: /merge-task bg-1, then /task-tree drive --until-done",
    "/tasks: bg-1 coder done",
    "/tasks: bg-2 researcher done (read-only)",
    "  said: NOTE.md names `npm test`, which matches package.json.",
    "/tasks: bg-3 direct done (read-only)",
    "/merge-task bg-1: main agent ran file_write ok",
    "/task-tree drive --until-done:",
    "  done: 3 of 3 nodes done"
  ]);
});

test("a run its time budget stops says not done and how to continue", async () => {
  const run = await main({ lines: sessionLines().slice(0, 2), extraArgs: ["--budget-ms", "1"] });
  const records = run.transcript[1]!.records;
  const outcome = at(records[records.length - 1], "taskTree") as Record<string, unknown>;
  assert.equal(outcome["done"], false);
  assert.equal(outcome["stopReason"], "time_budget");
  assert.equal(outcome["continueCommand"], "/task-tree drive --until-done");
  assert.ok((outcome["nodesDone"] as number) < (outcome["nodesTotal"] as number));
});
