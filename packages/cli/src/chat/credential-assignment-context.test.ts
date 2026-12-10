import { describe, expect, it } from "vitest";

import { credentialAssignmentIsProse } from "./credential-assignment-context.js";

/**
 * The predicate in isolation, so a change to it fails here rather than as a redacted word in a
 * user's terminal. The four inputs are exactly what the scrubber has at the point of decision: the
 * text before the key, the separator plus value as matched, and the rest of the line.
 */
function verdict(line: string, key: string): boolean {
  const offset = line.indexOf(key);
  const match = line.slice(offset).match(/^\S+[^\S\r\n]*[:=][^\S\r\n]*["']?[^\s"',}{]+/u)?.[0] ?? "";
  return credentialAssignmentIsProse({
    before: line.slice(0, offset),
    separatorAndValue: match.slice(key.length),
    after: line.slice(offset + match.length)
  });
}

describe("credentialAssignmentIsProse", () => {
  it("reads a credential word mid-sentence as prose", () => {
    expect(verdict("Check saved credentials: run `omega auth status` in a terminal.", "credentials")).toBe(true);
  });

  it("does not read the equals form as prose, wherever it sits", () => {
    expect(verdict("please set password=hunter2 before retrying", "password")).toBe(false);
  });

  it("does not read a quoted value as prose", () => {
    expect(verdict('the saved credential: "opaque-value"', "credential")).toBe(false);
  });

  it("does not read a value that ends the field as prose", () => {
    expect(verdict("saved credentials: opaque-value", "credentials")).toBe(false);
  });

  it("does not read a field name as prose", () => {
    expect(verdict("credentials: opaque-value and more words", "credentials")).toBe(false);
    expect(verdict('{"credentials": opaque and more words', "credentials")).toBe(false);
  });

  it("requires BOTH a phrase tail and a continuing sentence", () => {
    // phrase tail, nothing after → an assignment at the end of a field
    expect(verdict("the saved token: abc", "token")).toBe(false);
    // continues, but the key starts the line → a field name with prose in its value
    expect(verdict("token: abc and more", "token")).toBe(false);
  });

  it("is not fooled by a trailing comma or brace into thinking the sentence continues", () => {
    expect(verdict("the saved credentials: opaque, next", "credentials")).toBe(false);
  });
});
