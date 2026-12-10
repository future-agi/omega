// The held-out example, keyless: the solver is a recorded reply served in the vendor's wire format;
// the gold answers stay in the host process and are never sent to the model.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./held-out-output.ts";
import { MODEL, responder } from "./held-out-replies.ts";
import { main } from "./held-out.ts";

export const EXPECTED = [
  'PASS t1: normalized output "canberra" == gold "canberra"',
  'PASS t2: normalized output "6" == gold "6"',
  'FAIL t3: normalized output "wolframite" != gold "tungsten"',
  "held-out pass rate: 2/3; level 1 2/2"
];

test("each answer is graded against a gold the solver never sees", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.passRate, 2 / 3);
  for (const request of requests) {
    const body = JSON.stringify(request.body);
    assert.doesNotMatch(body, /Tungsten|Canberra"/, "no gold answer is in a request");
    assert.equal(request.view.messages.filter((m) => m.role === "user").length, 1);
  }
  assert.deepEqual(requests.map((r) => lastUserText(r.view)).length, 3);
});

test("omega gaia prints its usage, the tasks file, the model chain and the options, and exits 0 on --help", () => {
  const out = execFileSync("node", ["packages/cli/dist/index.js", "gaia", "--help"], { encoding: "utf8" });
  const lines = out.split("\n");
  assert.equal(lines[0], "usage: omega gaia run --tasks <tasks.json> [--env <path>] [--model <provider:model>] [--gemini-model <id>] [--max <n>] [--json]");
  assert.ok(lines.includes('  {"id": string, "question": string, "gold": string, "level"?: number}'), "the tasks file shape");
  assert.ok(lines.includes("The gold answer stays on the host: the solver never sees it, only the question."));
  // The model chain, in the order it is tried.
  assert.deepEqual(lines.filter((line) => /^ {2}\d\. /.test(line)).map((line) => line.trim().replace(/ \(.*$/, "")), [
    "1. Gemini Flash",
    "2. GPT-5.5",
    "3. Claude Opus"
  ]);
  assert.ok(lines.includes("Models without credentials are left out; with none, the command exits 1."));
  assert.deepEqual(lines.filter((line) => line.startsWith("  --")).map((line) => line.trim().split(" ")[0]), ["--tasks", "--env", "--model", "--gemini-model", "--max", "--json"]);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
