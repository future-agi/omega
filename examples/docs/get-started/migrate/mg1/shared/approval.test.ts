// The reviewer is asked once per call. The approved SELECT runs; the DELETE never reaches execute,
// and the model reads the refusal and its reason as the call's result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as output } from "./approval-output.ts";
import { executeSql, main } from "./approval.ts";
import { MODELS } from "../../../../_shared/models.ts";
import { SQL, SQL_ANSWER } from "./replies.ts";

test("SELECT is approved and runs; DELETE is refused before its body runs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran: string[] = [];
  const original = executeSql.execute;
  t.mock.method(executeSql, "execute", (input: { query: string }, context: never) => {
    ran.push(input.query);
    return original(input, context);
  });
  const { result, requests } = await withReplay({ exchanges: SQL }, main);

  assert.deepEqual(ran, ["SELECT count(*) FROM orders WHERE status = 'open'"]);
  assert.equal(result.toolResults[1]!.ok, false);
  assert.deepEqual(result.toolResults[1]!.content, { approval: "rejected", reason: "Deletes need a DBA." });
  assert.equal(requests[1]!.view.toolResults[1]!.output, '{"approval":"rejected","reason":"Deletes need a DBA."}');
  assert.equal(result.content, SQL_ANSWER);
  assert.equal(log.mock.calls.at(-1)!.arguments[0], `answer: ${SQL_ANSWER}`);
});

test("with no approveTool handler, every call to the tool is refused", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runAgent } = await import("@omega/core");
  const exchanges = [SQL[0]!, replyExchange(MODELS.openai, { id: "02", text: "I could not run the query." })];
  const { result } = await withReplay({ exchanges }, () =>
    runAgent(
      { name: "Orders assistant", instructions: "Use execute_sql.", model: MODELS.openai, tools: [executeSql] },
      "How many orders are open? Then delete the cancelled ones."
    )
  );
  assert.deepEqual(result.toolResults.map((call) => call.ok), [false, false]);
  assert.match(result.toolResults[0]!.error ?? "", /no approval handler is configured/);
});

test("the output script prints both results and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['execute_sql ok=true {"query":"SELECT count(*) FROM orders WHERE status = \'open\'","rows":42}'],
    ['execute_sql ok=false {"approval":"rejected","reason":"Deletes need a DBA."}'],
    [`answer: ${SQL_ANSWER}`]
  ]);
});
