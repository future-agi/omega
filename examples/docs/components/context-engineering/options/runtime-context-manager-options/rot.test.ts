// escalateRotSeverity's effect: a rot signal logged as continue_logged is below the default
// severity (halt_needs_review) and changes nothing; at continue_logged it starts the run fresh.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./rot.ts";
import { answer, toolCall } from "./replies.ts";

test("a logged rot signal starts the run fresh only when the threshold is lowered to it", async () => {
  const exchanges = [
    toolCall("01", "search_report", { phrase: "margins" }),
    answer("02", "The report has no section on margins."),
    toolCall("03", "search_report", { phrase: "margins" }),
    answer("04", "The report has no section on margins.")
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(result.byDefault, { events: ["turn 0: continue"], rot: ["empty_result_consumed"] });
  assert.deepEqual(result.logged, {
    events: ["turn 0: freshStart", "turn 0: fresh start 1"],
    rot: ["empty_result_consumed"]
  });
  // After the fresh start the request carries the brief, not the empty search.
  assert.ok(requests[3]!.view.messages[0]!.text.startsWith("[ANCHOR:GOAL] Find the section on margins."));
  assert.deepEqual(requests[3]!.view.toolResults, []);
});
