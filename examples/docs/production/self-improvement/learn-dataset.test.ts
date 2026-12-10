// omega learn cohort and export on the fixture dataset: an empty correction and a duplicate task are
// dropped, both capabilities are ready, and export writes a train file and a held-out file per
// capability, in the chosen format.
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { omega } from "./cli.ts";
import { main } from "./learn-dataset.ts";

test("13 rows curate to 11; export splits 9 for training and 2 held out", async (t) => {
  const write = t.mock.method(process.stdout, "write", () => true);
  const { dir, runs, files } = await main(true);
  write.mock.restore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(runs.map((run) => run.status), [0, 0]);
  const cohort = JSON.parse(runs[0]!.stdout);
  assert.equal(cohort.totalInputRows, 13);
  assert.equal(cohort.selectedRowCount, 11);
  assert.equal(cohort.droppedCount, 2);
  assert.equal(cohort.readyCapabilities, 2);
  assert.equal(cohort.readyForTraining, true);
  assert.deepEqual(JSON.parse(runs[1]!.stdout), {
    readyForTraining: true, trainRows: 9, holdoutRows: 2, holdoutRatio: 0.2,
    out: "train.jsonl", holdoutOut: "holdout.jsonl"
  });
  assert.equal(files.train.length, 9);
  assert.deepEqual(files.holdout.map((line) => JSON.parse(line)), [
    { prompt: "The size was wrong. Money back?", completion: "Offer an exchange first, then a refund if they decline." },
    { prompt: "Why was I charged for shipping?", completion: "Shipping is free over $50; check the basket total." }
  ]);
  assert.ok(!files.train.some((line) => files.holdout.includes(line)), "no held-out row is trained on");

  const full = JSON.parse(omega(["learn", "cohort", "--dataset", "weak-tasks.json", "--json"], dir).stdout);
  assert.deepEqual(full.dropped, { noCorrection: 1, duplicate: 1, overCap: 0 });
  const strict = JSON.parse(omega(["learn", "cohort", "--dataset", "weak-tasks.json", "--min-total-rows", "12"], dir).stdout);
  assert.equal(strict.readyForTraining, false);
  const half = JSON.parse(
    omega(["learn", "export", "--dataset", "weak-tasks.json", "--holdout-out", "h.jsonl", "--holdout-ratio", "0.5"], dir).stdout
  );
  assert.equal(half.holdoutRows, 5);
  assert.equal(half.trainRows, 6, "the train rows are counted");
  assert.equal(half.out, null, "but without --out no train file is written");
  assert.ok(!existsSync(join(dir, "train-half.jsonl")));
  const chat = omega(["learn", "export", "--dataset", "weak-tasks.json"], dir);
  const first = JSON.parse(chat.stdout.split("\n")[0]!);
  assert.deepEqual(first.messages.map((m: { role: string }) => m.role), ["user", "assistant"],
    "the default format is openai-chat, printed to stdout without --out");
});
