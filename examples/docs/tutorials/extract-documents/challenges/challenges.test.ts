// Tests for the challenge solutions of "Extract structured data from a pile of documents".
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProviderFromModel } from "@future-agi/omega-core";
import { MODELS } from "../../../_shared/models.ts";
import { withRoutedReplay } from "@future-agi/omega-core/testing";
import { createExtractor } from "../01-one-invoice.ts";
import { DELIVERY_NOTE } from "../pile.ts";
import { LABELS, REPAIR_NOTE, standIn, userTexts } from "../replies.ts";
import { dueDateOutput, main as dueDate } from "./01-optional-due-date.ts";
import { extractUntilFailures } from "./02-stop-after-failures.ts";

const acme = LABELS["acme-inv-2041.txt"]!;

test("challenge 1: dueDate is shown to the model, may be left out, and is kept when given", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  // The third run's reply has a key the contract refuses, and so has the reply to its repair turn.
  const replies = [{ ...acme }, { ...acme, dueDate: "2026-04-11" }, { ...acme, notes: "paid" }, { ...acme, notes: "paid" }];
  const outcomes: string[] = [];
  const { requests } = await withRoutedReplay(MODELS.openai, () => ({ text: JSON.stringify(replies.shift()) }), async () => {
    for (let run = 0; run < 3; run += 1) {
      outcomes.push(await dueDate().then((result) => String(result.value.dueDate), (error: Error) => error.message));
    }
  });
  assert.deepEqual(outcomes, ["undefined", "2026-04-11", "Structured output failed validation: $.notes is not allowed"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["INV-2041 due (not printed)", "INV-2041 due 2026-04-11"]);
  assert.equal(requests.length, 4, "the refused reply got one repair turn");
  assert.ok(userTexts(requests[3]!.view).at(-1)!.startsWith(REPAIR_NOTE));
  assert.ok(requests[0]!.view.system.endsWith(JSON.stringify(dueDateOutput.schema)), "the model sees the call's schema");
  const schema = dueDateOutput.schema as { required: string[]; properties: Record<string, unknown> };
  assert.equal(schema.required.includes("dueDate"), false);
  assert.ok("dueDate" in schema.properties);
});

test("challenge 2: after three failures the sweep stops starting files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "extract-documents-broken-"));
  try {
    for (let n = 10; n < 22; n += 1) writeFileSync(join(dir, `note-${n}.txt`), DELIVERY_NOTE.text);
    const { result, requests } = await withRoutedReplay(MODELS.openai, standIn, () =>
      extractUntilFailures(createExtractor(createProviderFromModel(MODELS.openai)), dir));
    assert.equal(result.total, 12);
    assert.equal(result.succeeded, 0);
    const aborted = result.results.filter((item) => item.error === "aborted");
    assert.ok(aborted.length >= 4, `at least four files never started (${aborted.length})`);
    assert.ok(requests.length < 24, `fewer than two calls per file (${requests.length})`);
    for (const request of requests) assert.match(userTexts(request.view)[0]!, /Delivery note DN-5581/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
