import { readFile } from "node:fs/promises";
import { Client } from "@langchain/langgraph-sdk";

const [apiUrl, tokenFile, assistant = "support"] = process.argv.slice(2);
if (!apiUrl || !tokenFile) throw new Error("Usage: node resume.mjs <deployment-url> <token-file> [assistant]");
const apiKey = (await readFile(tokenFile, "utf8")).trim();
const client = new Client({ apiUrl, apiKey, callerOptions: { maxRetries: 0 } });
const { thread_id: threadId } = await client.threads.create();
const input = (content) => ({ messages: [{ role: "user", content }] });
async function* join(lastEventId) {
  const subscription = new AbortController();
  try {
    yield* client.threads.joinStream(threadId, {
      streamMode: ["messages-tuple", "values"], lastEventId,
      signal: AbortSignal.any([subscription.signal, AbortSignal.timeout(30_000)])
    });
  } finally {
    subscription.abort();
  }
}
const checkPart = (part) => {
  if (part.event === "error") throw new Error(`${part.data.error}: ${part.data.message}`);
};

await client.runs.wait(threadId, assistant, { input: input("hello") });
let runId;
let cursor;
for await (const part of join()) {
  checkPart(part);
  if (part.event === "studio.replayed") {
    if (part.data.threadId !== threadId) throw new Error("The replay marker named a different thread.");
    console.log("stored replay: ready");
    ({ run_id: runId } = await client.runs.create(threadId, assistant, { input: input("another turn") }));
  } else if (runId && part.event === "values" && part.id?.startsWith(`${runId}:`)) {
    // Acknowledge a complete values frame, then leave the subscription without cancelling the run.
    cursor = part.id;
    break;
  }
}
if (!cursor) throw new Error("Stream ended before a live frame; read thread state before starting another run.");

// The demo waits for the run so the reconnect can check the stored suffix even with a one-piece model.
await client.runs.join(threadId, runId);
const run = await client.runs.get(threadId, runId);
if (run.status !== "success") throw new Error(`Run ${runId} ended with status ${run.status}; read thread state.`);
let caughtUp = false;
let snapshot;
for await (const part of join(cursor)) {
  checkPart(part);
  if (part.event === "studio.replayed") {
    caughtUp = true;
    break;
  }
  if (part.id === cursor) throw new Error("The acknowledged frame was repeated.");
  if (part.event === "values") snapshot = part.data;
}
if (!caughtUp || snapshot?.messages?.length !== 4) throw new Error("Replay did not restore both turns; read thread state.");
console.log(`rejoined: ${snapshot.messages.length} saved messages`);

const { values: { messages } } = await client.threads.getState(threadId);
const { id, type } = messages[0];
const content = "hello (edited)";
await client.threads.updateState(threadId, { values: { messages: [{ id, type, content }] } });
const edited = await client.threads.getState(threadId);
const runs = await client.runs.list(threadId);
const editRun = runs.find((run) => run.run_id === edited.metadata.run_id);
if (edited.values.messages[0].content !== content || edited.values.messages.length !== 4) {
  throw new Error("The edit did not preserve both turns.");
}
console.log(`edit: ${editRun?.status}, next=${edited.next.join(",")}`);
