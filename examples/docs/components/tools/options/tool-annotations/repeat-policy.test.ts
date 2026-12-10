// repeatPolicy: an identical read with no write since is answered without running; a write resets it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./repeat-policy.ts";

const MODEL = "openai:gpt-4o-mini";
const turn = (id: string, name: string, args: Record<string, unknown> = {}) =>
  replyExchange(MODEL, { id, toolCalls: [{ id: `call_${id}`, name, arguments: args }] });

test("read, read again, write, read: the second read does not run", async () => {
  const { result, requests } = await withReplay(
    {
      exchanges: [
        turn("01", "read_config"),
        turn("02", "read_config"),
        turn("03", "write_config", { key: "theme", value: "dark" }),
        turn("04", "read_config"),
        replyExchange(MODEL, { id: "05", text: "The theme is now dark." })
      ]
    },
    main
  );

  assert.deepEqual(result.runs, ["read_config", "write_config", "read_config"]);
  const second = result.result.toolResults[1]!;
  assert.equal(second.ok, true);
  assert.equal(second.metadata?.repeatSuppressed, true);
  assert.equal(second.metadata?.priorCallId, "call_01");
  const told = JSON.parse(requests[2]!.view.toolResults[1]!.output) as Record<string, unknown>;
  assert.equal(told.repeated, true);
  assert.equal(told.priorCallId, "call_01");
  assert.deepEqual(result.result.toolResults[3]!.content, { theme: "dark" });
  assert.deepEqual(requests.map((r) => r.view.tools), Array(5).fill(["read_config", "write_config"]));
});
