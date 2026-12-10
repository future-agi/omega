// "Save checkpoints to your own store": the saver keeps each thread's checkpoints in order across
// connections; the awaited onEvent stores each checkpoint before the next round starts; a store that
// throws stops the run; and a resume from the latest stored checkpoint, in a fresh saver, runs only
// the step that failed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOmega, type AgentWorkflowCheckpoint } from "@omega/core";
import {
  SqliteCheckpointSaver,
  main,
  outside,
  release,
  resumeRelease,
  saveCheckpoints,
  startRelease
} from "./save-checkpoints.ts";

function tempDb(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hw2-checkpoints-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  outside.cmsUp = false;
  outside.calls.length = 0;
  return join(dir, "checkpoints.sqlite");
}

const summary = (checkpoints: readonly AgentWorkflowCheckpoint[]) =>
  checkpoints.map((c) => `${c.phase}:${c.superstep}:${c.nextNodeIds.join(",")}`);

test("step 1: the saver keeps each thread's checkpoints in order, across connections", async (t) => {
  const path = tempDb(t);
  const writer = new SqliteCheckpointSaver(path);
  const run = await startRelease(writer, "thread-a");
  await startRelease(writer, "thread-b");
  writer.close();

  const reader = new SqliteCheckpointSaver(path); // another process would open it the same way
  t.after(() => reader.close());
  const history = await reader.history("thread-a");
  assert.deepEqual(history.map((c) => c.id), run.checkpoints.map((c) => c.id));
  assert.deepEqual(history, JSON.parse(JSON.stringify(run.checkpoints)), "a stored checkpoint is plain JSON");
  assert.equal((await reader.latest("thread-a"))!.id, run.checkpoints.at(-1)!.id);
  assert.equal(await reader.latest("thread-c"), undefined);
});

test("step 2: each checkpoint is stored before the next round starts", async (t) => {
  const saver = new SqliteCheckpointSaver(tempDb(t));
  t.after(() => saver.close());
  const toolsCalledAtSave: number[] = [];
  const probe = saveCheckpoints(saver, "release");
  const app = createOmega();
  const run = await app.runWorkflow(release, { version: "2.4.0" }, {
    onEvent: async (event) => {
      if (event.kind === "workflow.checkpointed") toolsCalledAtSave.push(outside.calls.length);
      await probe(event);
    }
  });

  assert.equal(run.status, "failed");
  assert.deepEqual(run.output, { error: "CMS returned 503" });
  assert.deepEqual(summary(await saver.history("release")), [
    "after_superstep:0:collect",
    "after_superstep:1:draft",
    "after_superstep:2:publish",
    "failed:3:"
  ]);
  // When checkpoint n was saved, only the tools of rounds up to n had run.
  assert.deepEqual(toolsCalledAtSave, [0, 1, 2, 3]);
});

test("a save that throws stops the run before the next round", async (t) => {
  tempDb(t);
  const app = createOmega();
  const run = await app.runWorkflow(release, { version: "2.4.0" }, {
    onEvent: async (event) => {
      if (event.kind === "workflow.checkpointed") throw new Error("checkpoint store unavailable");
    }
  });
  assert.equal(run.status, "failed");
  assert.deepEqual(run.output, { error: "checkpoint store unavailable" });
  assert.deepEqual(outside.calls, [], "no tool step ran after the first checkpoint failed to save");
});

test("step 3: a fresh saver resumes the thread from its latest checkpoint", async (t) => {
  const path = tempDb(t);
  const first = new SqliteCheckpointSaver(path);
  const failed = await startRelease(first, "release-2.4.0");
  first.close();
  assert.equal(failed.status, "failed");

  outside.cmsUp = true;
  const later = new SqliteCheckpointSaver(path);
  t.after(() => later.close());
  const resumed = await resumeRelease(later, "release-2.4.0");
  assert.equal(resumed.status, "succeeded");
  assert.deepEqual(resumed.output, { url: "https://example.com/2.4.0" });
  assert.deepEqual(outside.calls, ["collect_changes", "draft_notes", "publish_notes", "publish_notes"]);
  // The resumed run's checkpoints are saved to the same thread, numbered on from the failure.
  assert.deepEqual(summary(await later.history("release-2.4.0")), [
    "after_superstep:0:collect",
    "after_superstep:1:draft",
    "after_superstep:2:publish",
    "failed:3:",
    "after_superstep:4:final",
    "after_superstep:5:",
    "finished:5:"
  ]);
});

test("step 3: a thread with nothing saved is refused", async (t) => {
  const saver = new SqliteCheckpointSaver(tempDb(t));
  t.after(() => saver.close());
  await assert.rejects(resumeRelease(saver, "release-9.9.9"), {
    message: "No checkpoint saved for release-9.9.9."
  });
});

test("main runs, fails, resumes and prints both statuses", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const path = tempDb(t);
  const { history } = await main(path);
  assert.equal(history.length, 7);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["first run: failed; resumed run: succeeded"]
  ]);
});
