// Tests "Test without an API key": the output block (every test of the page passes), and that the
// tests can fail: a copy of the agent with a broken tool list, or a changed tool result, turns them
// red. It also shows that each model call gets its own copy of the message list.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { DIR, TEST_FILE, main as check, runTests } from "./check.ts";
import { main } from "./refund-desk.ts";

test("check that it works: the three tests pass with no key and no network", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await check();
  assert.equal(run.exit, 0);
  assert.deepEqual(run.lines, [
    "ok 1 - refunds an order delivered 12 days ago, after looking it up",
    "ok 2 - a tool that throws reaches the model as a failed result",
    "ok 3 - an agent that calls the model more often than scripted fails the test",
    "# tests 3",
    "# pass 3",
    "# fail 0"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [...run.lines, "(exit 0)"]);
});

/** Run the page's tests against a copy of the directory with one file changed. */
async function runChanged(file: string, change: (source: string) => string) {
  const dir = mkdtempSync(join(tmpdir(), "omega-keyless-"));
  try {
    cpSync(DIR, dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }\n'); // as in the repository
    const path = join(dir, file);
    const before = readFileSync(path, "utf8");
    const after = change(before);
    assert.notEqual(after, before, `the change to ${file} applies`);
    writeFileSync(path, after);
    return await runTests(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the tests fail when the agent loses its refund tool", async () => {
  const run = await runChanged("refund-desk.ts", (source) =>
    source.replace("tools: [lookupOrder, issueRefund]", "tools: [lookupOrder]"));
  assert.equal(run.exit, 1);
  assert.deepEqual(run.lines.filter((line) => line.startsWith("not ok")), [
    "not ok 1 - refunds an order delivered 12 days ago, after looking it up"
  ]);
});

test("the tests fail when a tool result changes what the model is shown", async () => {
  const run = await runChanged("refund-desk.ts", (source) =>
    source.replace("return { orderId, deliveredDaysAgo: days };", "return { orderId, days };"));
  assert.equal(run.exit, 1);
  assert.deepEqual(run.lines.filter((line) => line.startsWith("not ok")), [
    "not ok 1 - refunds an order delivered 12 days ago, after looking it up"
  ]);
});

test("the page's command is the test file in this directory", () => {
  assert.match(readFileSync(TEST_FILE, "utf8"), /Run: node --import tsx --test <this file>/);
});

test("step 2: the snapshots keep what the model was shown at each call; each call gets its own list", async () => {
  const kept: ModelRequest[] = [];
  const uncopied: ModelProvider = {
    id: "openai:gpt-4o-mini",
    supports: ["text"],
    async generate(request) {
      kept.push(request);
      return kept.length === 1
        ? { content: "", toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "A-100" } }] }
        : { content: "Order A-100 was delivered 12 days ago." };
    }
  };
  await main("When did order A-100 arrive?", { providerFromModel: () => uncopied });
  assert.notEqual(kept[0]!.messages, kept[1]!.messages, "each request holds its own list");
  assert.deepEqual(kept[0]!.messages.map((m) => m.role), ["system", "user"], "call 1's list is what call 1 was shown");

  const model = scriptedModel({
    id: "openai:gpt-4o-mini",
    turns: [
      { toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "A-100" } }] },
      "Order A-100 was delivered 12 days ago."
    ]
  });
  await main("When did order A-100 arrive?", { providerFromModel: () => model });
  assert.deepEqual(model.requests[0]!.messages.map((m) => m.role), ["system", "user"]);
  assert.deepEqual(model.requests[1]!.messages.map((m) => m.role), ["system", "user", "assistant", "tool"]);
});

test("limits: the scripted model cannot stream, so a run that requires streaming throws before calling it", async () => {
  const model = scriptedModel({ id: "openai:gpt-4o-mini", turns: ["Order A-100 is refunded."] });
  await assert.rejects(
    main("Refund order A-100.", { providerFromModel: () => model, streaming: "required" }),
    /^Error: Model provider openai:gpt-4o-mini does not support streaming\.$/
  );
  assert.equal(model.requests.length, 0);
});

test("limits: with stream: true the scripted model streams, so the same run works", async () => {
  const model = scriptedModel({ id: "openai:gpt-4o-mini", turns: ["Order A-100 is refunded."], stream: true });
  const { result } = await main("Refund order A-100.", { providerFromModel: () => model, streaming: "required" });
  assert.equal(result.content, "Order A-100 is refunded.");
  assert.equal(model.calls, 1);
});
