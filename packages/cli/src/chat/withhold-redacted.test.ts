import { describe, expect, it } from "vitest";

// The tests-only revision must compile before the implementation exists; a missing module
// still fails suite collection in Vitest rather than being mistaken for an assertion failure.
const helperModule = "./withhold-redacted.js";
const { withholdRedactedText } = await import(helperModule) as {
  withholdRedactedText: (text: string) => string;
};

describe("withholdRedactedText", () => {
  it.each([
    "password=correct horse battery staple",
    '{"token":"two words here"}',
    "--password correct horse battery staple",
    "Bearer fake.fixture.token followed by private words",
    "key sk-ant-FAKEFIXTURE1234567890 with more words",
    "jwt eyJmYWtlIjox.faketestpayload.faketestsignature with more words",
    "[redacted] password=correct horse battery staple",
    "[redacted-key] and [redacted-jwt]; password=correct horse battery staple",
    "first line\npassword=correct horse battery staple\nlast line",
    "path /Users/fixture/work; password=correct horse battery staple",
  ])("withholds the whole field when credential rules add a marker: %s", (text) => {
    expect(withholdRedactedText(text)).toBe("[redacted]");
  });

  it.each([
    ["", ""],
    ["  connection closed\ntry again  ", "  connection closed\ntry again  "],
    ["already [redacted] and [redacted-key]", "already [redacted] and [redacted-key]"],
    ["password=[redacted]", "password=[redacted]"],
    ["path /Users/fixture/work", "path ~/work"],
    ["path /home/fixture/work", "path ~/work"],
    [String.raw`path C:\Users\fixture\work`, String.raw`path ~\work`],
    ["[redacted] path /Users/fixture/work", "[redacted] path ~/work"],
    ["tokenBudget=42", "tokenBudget=42"],
  ])("preserves existing redaction behavior without a new credential marker: %s", (text, expected) => {
    expect(withholdRedactedText(text)).toBe(expected);
  });
});
