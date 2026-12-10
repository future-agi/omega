// The keyless test `omega hub check` runs: ten summaries come back in order, the too-long summary is
// repaired once, and the digest cites every note.
import assert from "node:assert/strict";
import { test } from "node:test";
import { scriptedModel } from "@omega/core/testing";
import { FEEDBACK, checkCitations, exitCodeFor, repairs, summarizeTool, run, validate } from "./main.ts";

test("every note is summarized in order, one summary is repaired, and the digest cites them all", async () => {
  const { summaries, digest, citations } = await run();
  assert.deepEqual(summaries.map((entry) => entry.id), FEEDBACK.map((entry) => entry.id));
  assert.deepEqual(summaries.filter((entry) => entry.urgent).map((entry) => entry.id), ["fb-03", "fb-07"]);
  assert.equal(repairs.length, 1);
  assert.match(repairs[0]!, /^fb-03: summary must be a string of at most 120 characters$/);
  assert.deepEqual(citations, { unknown: [], missing: [] });
  assert.ok(digest.split("\n").length <= 5);
});

test("the citation check names invented and missing ids; the shape check names its problems", () => {
  const summaries = [{ id: "fb-01" }, { id: "fb-02" }] as never;
  assert.deepEqual(checkCitations(summaries, "Fine [fb-01] and odd [fb-99]"), { unknown: ["fb-99"], missing: ["fb-02"] });
  assert.equal(validate({ sentiment: "positive", topics: ["a"], summary: "ok", urgent: false }).length, 0);
  assert.equal(validate({}).length, 4);
});

test("a reply with prose around a code fence still parses", async () => {
  const reply = 'Sure! Here is the summary:\n```json\n{"sentiment":"positive","topics":["a"],"summary":"ok","urgent":false}\n```\nAnything else?';
  const model = scriptedModel({ id: "chatty", turns: [reply] });
  const out: any = await (summarizeTool(model as any) as any).execute({ id: "n1", text: "fine" }, {});
  assert.equal(out.sentiment, "positive");
  assert.equal(out.id, "n1");
});

test("the citation check reads ids grouped in one bracket", () => {
  const summaries = ["fb-01", "fb-02", "fb-03"].map((id) => ({ id, sentiment: "neutral", topics: ["a"], summary: "s", urgent: false }));
  assert.deepEqual(checkCitations(summaries, "* Two notes [fb-01, fb-02]\n* One note [fb-03] and a ghost [fb-99]"), { unknown: ["fb-99"], missing: [] });
});

// The hub contract (5680df78e): an entry whose own check fails exits non-zero, so `omega hub run` does too.
// This one printed "cites an unknown note: 1" and exited 0.
test("the run exits non-zero when the digest cites an unknown note or leaves one out", () => {
  assert.equal(exitCodeFor({ unknown: [], missing: [] }), 0);
  assert.equal(exitCodeFor({ unknown: ["fb-99"], missing: [] }), 1);
  assert.equal(exitCodeFor({ unknown: [], missing: ["fb-02"] }), 1);
});
