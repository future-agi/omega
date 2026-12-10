// Options example: CreateAgentMessageInput, a message's identity and content: id, timestamp,
// content and contentSummary.
import { InMemoryAgentMailboxStore, createAgentMessage } from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const worker = { id: "agent:worker", kind: "agent" as const };
const base = { from: lead, to: worker, intent: "delegation" as const };

export async function main() {
  const text = "Rewrite the retry loop. ".repeat(12);
  const long = createAgentMessage({ ...base, content: text }); // (1)
  const json = createAgentMessage({ ...base, content: { test: "test_upload_retry", attempts: 3 } });
  const parts = createAgentMessage({
    ...base,
    content: [
      { type: "text", text: "See the failing run" },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }
    ]
  });
  const summarised = createAgentMessage({
    ...base, content: text, contentSummary: "Fix the retry"
  });

  const store = new InMemoryAgentMailboxStore();
  const session = await store.saveSession({
    objective: "Fix the flaky upload test",
    participants: [{ endpoint: lead, role: "main" }],
    createdAt: "2026-09-25T09:00:00.000Z"
  });
  const send = (message: Parameters<typeof createAgentMessage>[0]) =>
    store.appendDelivery({ sessionId: session.id, sequence: 1, message,
      createdAt: "2026-09-25T09:00:00.000Z" });
  const unpinned = { ...base, content: "Fix test_upload_retry" };
  const a = await send(unpinned); // (2)
  const b = await send(unpinned);
  const pinned = { ...unpinned, id: "msg-fix-1", timestamp: "2026-09-25T09:00:00.000Z" };
  const c = await send(pinned); // (3)
  const d = await send(pinned);
  return {
    generatedId: long.id.startsWith("msg_"),
    summaries: {
      long: `${long.contentSummary?.length} characters, ends with ...: ${
        long.contentSummary?.endsWith("...")}`,
      json: json.contentSummary,
      parts: parts.contentSummary,
      given: summarised.contentSummary
    },
    unpinnedAppendedTwice: a.id !== b.id,
    pinnedAppendedTwice: c.id === d.id
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
