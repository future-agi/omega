// createForgeTool: a tool is adopted only when its self-tests pass; an empty capability never reaches
// the forge; the result is structured and execute never throws.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeToolForge, createForgeTool } from "@omega/core";
import { codeWriter, main } from "./forge-tool.ts";

test("the forge adopts a tool whose tests pass and refuses one whose tests fail", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "forge_tool:        ok true, adopted true, forges used 1",
    'parse_csv_row:     {"fields":["A-1042","shipped"]}',
    "empty capability:  ok false, adopted false, forges used 1",
    "failing self-test: ok true, adopted false, forges used 1"
  ]);
});

test("the tool is named forge_tool, is not read-only, and is medium risk", () => {
  const tool = createForgeTool({ forge: new RuntimeToolForge({ codegen: codeWriter({ fields: [] }) }) });
  assert.equal(tool.name, "forge_tool");
  assert.equal(tool.annotations?.readOnly, false);
  assert.equal(tool.annotations?.risk, "medium");
  assert.equal(tool.annotations?.approval, undefined, "it sets no approval policy of its own");
});
