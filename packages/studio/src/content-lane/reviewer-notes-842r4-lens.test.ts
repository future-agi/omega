import { expect, it } from "vitest";
import { REVIEWER_NOTE_WITHHELD, StudioReviewerNotes } from "./reviewer-notes.js";

it("masks reviewer notes in step output keys and preserves envelope fields", () => {
  const notes = new StudioReviewerNotes();
  notes.readDecision({ reason: 'Review "invoice" before closing.', response: "status" });
  const step = { id: "status", status: "succeeded", output: [{
    'Review "invoice" before closing.': { status: "approved", count: 1 },
    'prefix: Review "invoice" before closing.': "forwarded"
  }] };
  expect(notes.redact(step)).toEqual({ id: "status", status: "succeeded", output: [{
    [REVIEWER_NOTE_WITHHELD]: { [REVIEWER_NOTE_WITHHELD]: "approved", count: 1 },
    [`prefix: ${REVIEWER_NOTE_WITHHELD}`]: "forwarded"
  }] });
});
