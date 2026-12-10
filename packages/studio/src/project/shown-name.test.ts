// OME-1286: which keys and names read from a project file a validation message may show. The same cases run against the
// copies in @omega/studio (project/parse-error.ts), @omega/studio-protocol (shown-name.ts) and @omega/core (shown-name.ts).
import { describe, expect, it } from "vitest";
import { isShownName, looksLikeCredential, shownName } from "./parse-error.js";

const SHOWN = [
  "colour", "OPENAI_API_KEY", "ttlMinutes", "my-entry.v2", "_private", "disk-cache", "NODE_OPTIONS", "LD_PRELOAD",
  "a".repeat(64), "OMEGA_STUDIO_SESSION_KEY_ROTATION_DAYS_LONG_NAME"
];
/** [label, text]: every text holds the marker OME1286, and none may be shown. */
const HIDDEN: ReadonlyArray<readonly [string, string]> = [
  ["a pasted dotenv line used as a key", ["OPENAI_API_KEY=sk", "live", "OME1286" + "a".repeat(16)].join("-")],
  ["an sk- token", ["sk", "proj", "OME1286" + "a".repeat(20)].join("-")],
  ["an sk- token after an underscore", ["MY_sk", "OME1286" + "a".repeat(10)].join("-")],
  ["a GitHub token", ["ghp", "OME1286" + "a".repeat(24)].join("_")],
  ["a GitHub token after a prefix", ["LD", "ghs", "OME1286" + "a".repeat(12)].join("_")],
  ["a fine-grained GitHub token", ["github", "pat", "11OME1286" + "a".repeat(6)].join("_")],
  ["a GitLab token", ["glpat", "OME1286" + "a".repeat(10)].join("-")],
  ["a Slack token", ["xoxb", "OME1286", "abcdef"].join("-")],
  ["an AWS access key id", "AKIA" + "OME1286" + "EXAMPLEKEY"],
  ["a Google API key", "AIza" + "OME1286" + "a".repeat(16)],
  ["a JWT", "eyJOME1286hbGciOiJIUzI1NiJ9"],
  ["a long run of mixed capitals and digits", "OMEGA_OME1286ABCDEF0123456789ABCDEF0123"],
  ["a long run of mixed lowercase and digits", "ome1286abcdef0123456789abcdef01234"],
  ["a key with a space", "OME1286 key"],
  ["a key that starts with a digit", "1OME1286"],
  ["a key with a slash", "config/OME1286"],
  ["a dotfile", ".OME1286"],
  ["a key over 64 characters", `OME1286${"a".repeat(60)}`],
  ["a key with a quote", 'OME1286"x']
];

describe("shownName", () => {
  it.each(SHOWN)("shows %s: a safe name that does not look like a credential", (name) => {
    expect(isShownName(name)).toBe(true);
    expect(shownName(name)).toBe(name);
  });

  it.each(HIDDEN)("never shows %s, only its length", (_label, text) => {
    expect(isShownName(text)).toBe(false);
    expect(shownName(text)).toBe(`an unknown key (${text.length} chars)`);
    expect(shownName(text, "a name")).toBe(`a name (${text.length} chars)`);
    expect(shownName(text)).not.toContain("OME1286");
  });

  it("looksLikeCredential reads prefixes only at a word start, and long runs only when they mix classes", () => {
    expect(looksLikeCredential("risk-level")).toBe(false);
    expect(looksLikeCredential("task-runner")).toBe(false);
    expect(looksLikeCredential("x-sk-OME1286")).toBe(true);
    expect(looksLikeCredential("A".repeat(40))).toBe(false);
    expect(looksLikeCredential(`${"A".repeat(31)}1`)).toBe(true);
    expect(looksLikeCredential(`${"A".repeat(30)}1`)).toBe(false);
    expect(isShownName("")).toBe(false);
  });
});
