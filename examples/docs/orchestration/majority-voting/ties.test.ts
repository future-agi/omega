// ada and cy answer "Red"/"red", bo "blue", di "green": 2 of 4 is a plurality, not a majority. With
// only ada and bo the lead is tied; without a tieBreaker the first declared answer wins with
// decidedBy "none", and with one the judge sees the tied candidates as JSON data and picks "blue".
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./ties.ts";

const replies: Record<string, string> = { ada: "Red", bo: "blue", cy: "red", di: "green", judge: '{"key":"blue"}' };

test("plurality, none and tieBreaker", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODELS.openai, (view) => {
    const id = Object.keys(replies).find((name) => view.system.includes(`You are ${name}.`))!;
    return { text: replies[id]! };
  }, main);
  // 4 voters, then 2, then 2 and the judge.
  assert.equal(requests.length, 9);
  assert.equal(result.plurality.decidedBy, "plurality");
  assert.equal(result.plurality.winner, "Red");
  assert.deepEqual({ ...result.plurality.counts }, { red: 2, blue: 1, green: 1 });
  assert.equal(result.none.decidedBy, "none");
  assert.equal(result.none.winner, "Red");
  assert.equal(result.tieBreaker.decidedBy, "tieBreaker");
  assert.equal(result.tieBreaker.winner, "blue");

  const judgeRequests = requests.filter((request) => request.view.system.includes("You are judge."));
  assert.equal(judgeRequests.length, 1);
  const data = JSON.parse(lastUserText(judgeRequests[0]!.view));
  assert.equal(data.task, "Pick a colour for the release banner.");
  assert.deepEqual(data.candidates, [
    { key: "red", answer: "Red", count: 1 },
    { key: "blue", answer: "blue", count: 1 }
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'plurality: "Red" {"red":2,"blue":1,"green":1}',
    'none: "Red" {"red":1,"blue":1}',
    'tieBreaker: "blue" {"red":1,"blue":1}'
  ]);
});
