import { expect, it } from "vitest";
import { collectedResult } from "./calls.js";

it.each([
  ["The ask stayed open for Trip Planner to collect.", "Trip Planner made a collect request"],
  ["The wait ended.", "A collect request was made"]
])("describes a collect without claiming an answer when status is absent (%s)", (message, subject) => {
  const collectedBy = { callId: "collect", afterMs: 9_300 };
  const result = collectedResult({ askId: "handle", status: "timed_out", open: true, message }, collectedBy);
  expect(result).toMatchObject({ open: false, collectedBy });
  expect(result).toHaveProperty("message", expect.stringContaining(`${subject} in collect, 9.3 s after the ask. The outcome was not recorded.`));
  expect(result).toHaveProperty("message", expect.not.stringMatching(/collected the answer|answer was collected/));
});
