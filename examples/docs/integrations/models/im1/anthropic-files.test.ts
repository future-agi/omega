// The Files section of the Anthropic page: upload once, then refer to the file by id in a message.
import assert from "node:assert/strict";
import { writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./anthropic-files.ts";

test("anthropic files: an uploaded file goes into a message by id", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-files-"));
  const path = join(dir, "report.pdf");
  await writeFile(path, "%PDF-1.4\n");
  const urls: string[] = [];
  let messageBody: { messages: Array<{ content: Array<Record<string, unknown>> }> } | undefined;
  const fake = (async (url: string, init: RequestInit) => {
    urls.push(`${init.method} ${url}`);
    if (url.endsWith("/v1/files")) {
      return Response.json({ id: "file_011CNha8", type: "file", filename: "report.pdf", mime_type: "application/pdf", size_bytes: 9, created_at: "2025-01-01T00:00:00Z", downloadable: false, expires_at: null });
    }
    messageBody = JSON.parse(String(init.body));
    const events = [
      { type: "message_start", message: { id: "msg_1", model: "claude-sonnet-4-6", usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "A summary." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
      { type: "message_stop" }
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const result = await main(path, fake);
  assert.equal(result.content, "A summary.");
  assert.deepEqual(urls, ["POST https://api.anthropic.com/v1/files", "POST https://api.anthropic.com/v1/messages"]);
  assert.deepEqual(messageBody!.messages[0]!.content[1], { type: "document", source: { type: "file", file_id: "file_011CNha8" }, title: "Report" });
});
