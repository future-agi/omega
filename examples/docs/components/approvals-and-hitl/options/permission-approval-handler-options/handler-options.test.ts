// metadata is stored on the queued request; pendingReason replaces the reason the model reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./handler-options.ts";

const MODEL = "openai:gpt-4o-mini";

test("the request keeps the metadata and the full arguments; the model reads the pendingReason", async () => {
  const { result, requests } = await withReplay(
    {
      exchanges: [
        replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "rotate_key", arguments: { service: "billing" } }] }),
        replyExchange(MODEL, { id: "02", text: "The rotation is pending with security." })
      ]
    },
    main
  );
  assert.deepEqual(result.queued.metadata, { channel: "#security" });
  assert.deepEqual(result.queued.arguments, { service: "billing" });
  assert.equal(result.queued.reason, "Tool policy requires approval for every call.");
  assert.equal(
    requests[1]!.view.toolResults[0]!.output,
    '{"approval":"rejected","reason":"Queued for the security on-call. Tell the user it is pending."}'
  );
  const metadata = result.result.toolResults[0]!.metadata?.approval as { metadata: Record<string, unknown> };
  assert.equal(metadata.metadata.permissionRequestId, result.queued.id);
  assert.equal(metadata.metadata.permissionStatus, "pending");
});
