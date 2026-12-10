// approvalRequired only adds: a "never" writer is sent to the handler, a read-only tool still runs,
// and a tool whose own policy asks keeps its own reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./approval-required.ts";

const MODEL = "openai:gpt-4o-mini";

test("plan mode refuses the writers and lets the reader run", async () => {
  const { result } = await withReplay(
    {
      exchanges: [
        replyExchange(MODEL, {
          id: "01",
          toolCalls: [
            { id: "call_1", name: "read_file", arguments: { path: "notes/a.md" } },
            { id: "call_2", name: "save_note", arguments: { text: "archive a.md" } },
            { id: "call_3", name: "delete_file", arguments: { path: "notes/a.md" } }
          ]
        }),
        replyExchange(MODEL, { id: "02", text: "Plan: archive a.md, then delete it." })
      ]
    },
    main
  );

  assert.deepEqual(result.ran, ["read_file"]);
  assert.deepEqual(
    result.result.toolResults.map((call) => call.content),
    [
      { path: "notes/a.md", text: "hello" },
      { approval: "rejected", reason: "Plan mode: save_note may change something." },
      { approval: "rejected", reason: "Deletes cannot be undone." }
    ]
  );
});
