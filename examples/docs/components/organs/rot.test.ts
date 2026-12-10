// An unattended detector stops the run on an empty result; an interactive one pauses; a
// `continue_logged` disposition records the signal and lets the agent go on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContextRotDetector } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { READ_REPORT as read, main as output } from "./rot-output.ts";
import { main } from "./rot.ts";

delete process.env.OMEGA_LIVE_MODEL;

const guess = replyExchange(MODELS.openai, { id: "02", text: "EMEA had a flat week." });

test("unattended: the run halts for review before the model plans on nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();
  assert.equal(requests.length, 1);
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "signal: empty_result_consumed on sales_report, disposition halt_needs_review",
    'answer: ""'
  ]);
  assert.equal(result.contextRot?.length, 1);
});

test("interactive: the same result pauses the run", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: [read] }, () =>
    main(createContextRotDetector({ interactive: true }))
  );
  assert.equal(result.contextRot?.[0]?.disposition, "pause");
});

test("continue_logged: the signal is recorded and the run goes on", async (t) => {
  t.mock.method(console, "log", () => {});
  const detector = createContextRotDetector({
    dispositions: { empty_result_consumed: "continue_logged" }
  });
  const { result, requests } = await withReplay({ exchanges: [read, guess] }, () => main(detector));
  assert.equal(requests.length, 2);
  assert.equal(result.content, "EMEA had a flat week.");
  assert.equal(result.contextRot?.[0]?.disposition, "continue_logged");
});
