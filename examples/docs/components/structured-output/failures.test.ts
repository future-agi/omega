// What runJson does with each kind of reply, and the table the page prints from it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as table } from "./failures-output.ts";
import { main as failures } from "./failures.ts";
import { reply } from "./replies.ts";

test("each reply leads to the outcome the page's table shows", async () => {
  assert.deepEqual(await table(), [
    "valid JSON:",
    '  value {"category":"bug"}',
    "JSON in one fenced block:",
    '  value {"category":"billing"}',
    "JSON after prose:",
    '  value {"category":"bug"}',
    "a value outside the enum, then a valid repair:",
    '  value {"category":"bug"}',
    "prose, twice:",
    "  throws Structured output expected JSON, but parsing failed: <the parser's message>",
    "a value outside the enum, twice:",
    '  throws Structured output failed validation: $.category must be one of ["billing","bug","other"]',
    "valid, but parse throws:",
    "  throws Route 'other' tickets by hand.",
    "empty, twice:",
    "  throws The model returned no user-visible content during turn 1."
  ]);
});

test("a fenced reply is unwrapped, and parse's own error is thrown as is, with no repair turn", async () => {
  const exchanges = [reply('```json\n{"category":"bug"}\n```', "01"), reply('{"category":"other"}', "02")];
  const { result, requests } = await withReplay({ exchanges }, () => failures(2));
  assert.deepEqual(result, ['value {"category":"bug"}', "throws Route 'other' tickets by hand."]);
  assert.equal(requests.length, 2);
});
