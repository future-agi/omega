// signal: the input's signal wins over the option, so an aborted option signal is ignored when the
// input carries one. journal: the retry replays the charge the first try finished, traced as
// `tool.replayed`, and the card is charged once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./run-signal-and-journal.ts";
import { RECORDED, main as noKey } from "./run-signal-and-journal-no-key.ts";

test("main charges the card once across the journaled retry", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(result.charges, 1);
  assert.equal(result.replayed, 1);
});

test("signal precedence and a per-call journal", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await noKey();
  assert.equal(result.optionOnly, "AbortError");
  assert.equal(result.inputWins.content, "Charged 20 dollars.");
  assert.equal(result.firstTry, "rejected");
  assert.equal(result.charges, 1);
  assert.equal(result.replayed, 1);
  assert.equal(result.retry.toolResults[0]!.metadata?.replayed, true);
  assert.equal(requests.length, 6, "the aborted run sent no request");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "option signal only: AbortError",
    "input signal wins:  Charged 20 dollars.",
    "journal, first try: rejected",
    "journal, retry:     Charged 20 dollars.",
    "replayed 1, charged 1 time"
  ]);
});
