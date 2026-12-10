// README hero: hero-demo.ts draws the flagship run live. It runs to the accepted answer with no API
// key and no network, tells the same story as the flagship's output block (incident-team-output.ts),
// shows the goal, the team and the budget from the first frame, and fits the terminal the recording
// uses (docs/assets/readme/demos/hero.tape: 23 rows of 93 columns).
import assert from "node:assert/strict";
import { test } from "node:test";
import { run, story } from "./incident-team-output.ts";
import { ROWS, main } from "./hero-demo.ts";

const COLUMNS = 93;
const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

const FINAL = [
  "  omega   society tree · scripted models, real runtime",
  "",
  "  goal   Find why checkout returns 500 since 14:05",
  "  team   sre · reviewer · dev",
  "  check  your code: the answer must quote a real log line from before the first 500",
  "  budget helper levels ■ 1 of 1   deadline 60 s ✓ finished inside   model calls 11",
  "",
  "  ◆ team   plan: logs → cause → fix",
  "  ├─ ✓ logs   sre       5 log lines, 14:02:10 to 14:05:40",
  "  ├─ ✓ cause  reviewer  the database ran out of connections",
  "  ├─ ✓ fix    dev       raise the database pool to 200 connections",
  '  ├─ ✗ check  rejected  "14:05:40 db pool 97/100 connections in use" is after the first 500',
  "  ├─ ◆ helper team, told why   plan: logs → cause → fix",
  "  │  ├─ ✓ logs   sre       5 log lines, 14:02:10 to 14:05:40",
  "  │  ├─ ✓ cause  reviewer  deploy d-4812 set the payment timeout to 0 ms",
  "  │  ├─ ✓ fix    dev       revert d-4812",
  "  │  ╰─ ✓ check  passed",
  "  ╰─ ✓ check  passed    again, on the merged result",
  "",
  "    ACCEPTED   deploy d-4812 set the payment timeout to 0 ms",
  '     evidence  "14:04:51 deploy d-4812 set PAYMENT_TIMEOUT_MS=0"',
  "          fix  revert d-4812"
];

test("the hero runs the README flagship to the accepted answer, keyless, and tells the same story", async () => {
  const hero = await main();
  assert.equal(hero.tree.rootResult.succeeded, true);
  // The same run as the flagship's output block: its story, read from the hero's own tree and calls.
  assert.deepEqual(story(hero.tree, hero.calls), (await run()).lines);
  assert.deepEqual(hero.lines.map((line) => line.trimEnd()), FINAL);
});

test("frame by frame: the goal and the team first, the rejection before the helper team, the answer last", async () => {
  const frames: string[][] = [];
  const hero = await main({ color: true, onFrame: (lines) => frames.push(lines.map(plain)) });
  const first = frames[0]!;
  assert.ok(first.includes("  goal   Find why checkout returns 500 since 14:05"));
  assert.ok(first.includes("  team   sre · reviewer · dev"));
  assert.ok(first.some((line) => line.startsWith("  budget helper levels □ 0 of 1   deadline 60 s")));

  const at = (text: string) => frames.findIndex((frame) => frame.some((line) => line.includes(text)));
  const planned = at("plan: logs → cause → fix");
  const rejected = at('rejected  "14:05:40 db pool 97/100 connections in use"');
  const helper = at("helper team, told why");
  const accepted = at("ACCEPTED");
  assert.ok(0 < planned && planned < rejected && rejected < helper && helper < accepted, `${planned} ${rejected} ${helper} ${accepted}`);
  assert.equal(accepted, frames.length - 1);
  assert.deepEqual(frames.at(-1)!.map((line) => line.trimEnd()), FINAL);
  assert.deepEqual(hero.lines.map(plain), frames.at(-1));

  // Every frame fits the recording's terminal and names no node or task ids.
  for (const frame of frames) {
    assert.ok(frame.length <= ROWS, `taller than ${ROWS} rows: ${frame.length}`);
    for (const line of frame) {
      assert.ok([...line].length <= COLUMNS, `wider than ${COLUMNS} columns: ${line}`);
      assert.doesNotMatch(line, /node-|task_/);
    }
  }
});
