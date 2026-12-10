// The composer's one line under the box that says how the next turn is sent (Run settings, and "Send without a
// conversation" in it): nothing by default, each said once, sent-alone first, never an empty line.
import { describe, expect, it } from "vitest";
import { sendNote, STATELESS_NOTE } from "./Composer.js";

describe("sendNote", () => {
  it("says nothing when the turn is sent as by default", () => {
    expect(sendNote(false, undefined)).toBeUndefined();
    expect(sendNote(false, "")).toBeUndefined();
  });

  it("says the run options set, Stateless, or both in that order", () => {
    expect(sendNote(false, "Cancel if this page closes")).toBe("Cancel if this page closes");
    expect(sendNote(true, undefined)).toBe(STATELESS_NOTE);
    expect(sendNote(true, "Starts after 2 s")).toBe(`${STATELESS_NOTE} Starts after 2 s`);
  });
});
