// executedRealityCertifier and llmNodeDecomposer options, keyless: the verifier and the decomposer
// are recorded replies; the prompts they were sent are checked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./certifier-options-output.ts";
import { MODEL, responder } from "./certifier-options-replies.ts";
import { main } from "./certifier-options.ts";

export const EXPECTED = [
  "certificate: pass, kind execute, timeout 5000",
  "split: Lowercase the text | Join words with -"
];

test("the options reach the verifier's prompt, the port and the certificate", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(result.lines, EXPECTED);
  const check = lastUserText(requests[0]!.view);
  assert.match(check, /DELIVERABLE CONTEXT:\nslug\.mjs exports slugify\(text\)/);
  assert.match(check, /1\. spaces — input: "Hi There" -> expected: "hi-there"/);
  assert.match(check, /Available in the environment: node 22 in a POSIX shell\./);
  const split = lastUserText(requests[1]!.view);
  assert.match(split, /^Split into steps a unit test can check\.\n\nGOAL:\nslugify lowercases/);
  assert.match(split, /Reply with ONLY a JSON array of 2–2 objects/);
  // Built-in providers send only system messages as the system prompt; the decomposer's own
  // system text travels on `agent.instructions` and does not reach the model.
  assert.equal(requests[1]!.view.system, "");
  assert.equal(requests[0]!.view.system, "");
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
