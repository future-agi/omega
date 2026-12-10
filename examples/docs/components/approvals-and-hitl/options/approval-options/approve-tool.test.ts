// approveTool: absent means refuse; present decides; a handler that throws rejects the whole run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { approveEverything, brokenHandler, closeAccount, main, safeHandler } from "./approve-tool.ts";

const MODEL = "openai:gpt-4o-mini";
const CALL = replyExchange(MODEL, {
  id: "01",
  toolCalls: [{ id: "call_01", name: "close_account", arguments: { accountId: "ACC-3" } }]
});
const ANSWER = replyExchange(MODEL, { id: "02", text: "Done." });

test("with no handler the gated call is refused, and the model reads why", async () => {
  const { result, requests } = await withReplay({ exchanges: [CALL, ANSWER] }, () => main());
  assert.deepEqual(result.toolResults[0]!.content, {
    approval: "rejected",
    reason: "Tool approval is required, but no approval handler is configured."
  });
  assert.match(requests[1]!.view.toolResults[0]!.output, /no approval handler is configured/);
});

test("a handler that approves lets the call run", async () => {
  const { result } = await withReplay({ exchanges: [CALL, ANSWER] }, () => main(approveEverything));
  assert.deepEqual(result.toolResults[0]!.content, { accountId: "ACC-3", closed: true });
});

test("a handler that throws rejects the run; one that catches refuses the call instead", async () => {
  await assert.rejects(withReplay({ exchanges: [CALL] }, () => main(brokenHandler)), /approval service unreachable/);
  const { result } = await withReplay({ exchanges: [CALL, ANSWER] }, () => main(safeHandler));
  assert.deepEqual(result.toolResults[0]!.content, {
    approval: "rejected",
    reason: "Could not reach the approver: approval service unreachable."
  });
});

test("when the handler throws, calls before it in the same turn have already run", async () => {
  const ran: string[] = [];
  const note = tool({
    name: "note",
    description: "Write a note.",
    inputSchema: { text: "string" },
    execute: ({ text }: { text: string }) => {
      ran.push(text);
      return { noted: text };
    }
  });
  const turn = replyExchange(MODEL, {
    id: "01",
    toolCalls: [
      { id: "call_1", name: "note", arguments: { text: "closing ACC-3" } },
      { id: "call_2", name: "close_account", arguments: { accountId: "ACC-3" } }
    ]
  });
  const agent = { name: "Accounts agent", instructions: "Close accounts.", model: MODEL, tools: [note, closeAccount] };
  await assert.rejects(
    withReplay({ exchanges: [turn] }, () => runAgent(agent, "Close ACC-3.", { approveTool: brokenHandler })),
    /approval service unreachable/
  );
  assert.deepEqual(ran, ["closing ACC-3"], "the earlier call ran before the handler threw");
});
