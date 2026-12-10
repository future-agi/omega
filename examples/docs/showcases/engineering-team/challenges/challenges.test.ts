// The challenges of "An engineering team of agents", keyless: two subtasks at a time, and a docs
// crew that waits for the engineers and reads their verified code.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { lastUserText } from "@omega/core/testing";
// scripted.ts is imported first: it removes OMEGA_LIVE_MODEL before team.ts reads it.
import { CODE, withScriptedModel } from "../scripted.ts";
import { tempDir } from "../repo.ts";
import { readTrace } from "../trace.ts";
import { main as twoAtATime } from "./01-two-at-a-time.ts";
import { main as docsReadTheCode } from "./02-docs-read-the-code.ts";

async function inTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = tempDir("omega-engineering-team-challenge-");
  try {
    return await work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const fanOutOf = (dir: string) =>
  readTrace(join(dir, "trace.jsonl")).find((entry) => entry.kind === "fanout")?.text;

test("challenge 1: at most two subtasks at a time, and the feature still verifies", async () => {
  await inTempDir(async (dir) => {
    const { result, requests } = await withScriptedModel(() => twoAtATime(dir));
    assert.equal(result.result.verified, true);
    assert.equal(fanOutOf(dir), "children=4/4 concurrency=2 parallel=true");
    assert.equal(requests.length, 18, "the same calls as the four-at-once run");
  });
});

test("challenge 2: the docs crew runs after the engineers and reads their verified code", async () => {
  await inTempDir(async (dir) => {
    const { result, requests } = await withScriptedModel(() => docsReadTheCode(dir));
    assert.equal(result.result.verified, true);
    assert.equal(fanOutOf(dir), "children=4/4 concurrency=1 parallel=false");

    const writer = (index: number) => /You write docs\//.test(requests[index]!.view.system);
    const engineer = (index: number) => /You may change only: src\//.test(requests[index]!.view.system);
    const firstWriter = requests.findIndex((_, index) => writer(index));
    const lastEngineer = Math.max(...requests.map((_, index) => (engineer(index) ? index : -1)));
    assert.ok(lastEngineer >= 0 && lastEngineer < firstWriter, "every engineer's call comes before the first writer's");

    const briefs = requests.filter((_, index) => writer(index) && requests[index]!.view.toolResults.length === 0);
    assert.equal(briefs.length, 4, "round 1 forks three writers, round 2 one");
    for (const brief of briefs) {
      const text = lastUserText(brief.view);
      assert.ok(text.includes(`Verified by a teammate, src/slugify.js:\n${CODE.slugify}`));
      assert.ok(text.includes(`Verified by a teammate, src/truncate.js:\n${CODE.truncate}`), "the fixed truncate");
      assert.ok(text.includes(`Verified by a teammate, src/reading-time.js:\n${CODE["reading-time"]}`));
    }
    const engineers = requests.filter((request) => /You may change only: src\//.test(request.view.system));
    assert.ok(engineers.every((request) => !lastUserText(request.view).includes("Verified by a teammate")));
  });
});
