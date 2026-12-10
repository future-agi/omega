// Call an Omega deployment with familiar LangGraph method names, but Omega response shapes.
import { randomUUID } from "node:crypto";
import type { RemoteStreamPart } from "@omega/sdk";
import { Client as LangGraphClient, type LangGraphAgentClient } from "@omega/sdk/langgraph";
type Client = LangGraphAgentClient;

// Step 1: create your own assistant and thread, without changing the entry's default.
export async function seed(client: Client, namespace: string) {
  const metadata = { example: namespace };
  const assistant = await client.assistants.create("support", {
    name: "Support SDK example",
    config: { instructions: "Answer briefly.", metadata },
    default: false
  });
  const thread = await client.threads.create({ entryId: "support", metadata });
  return { assistant, thread };
}

// Step 2: search and count only this example's assistant, using active-version metadata.
export async function findAssistants(client: Client, namespace: string) {
  const filter = { entry: "support", name: "Support", metadata: { example: namespace } };
  const matches = await client.assistants.search({ ...filter, limit: 10, offset: 0 });
  const total = await client.assistants.count(filter);
  return { matches, total };
}

// Step 3: replace the whole config, read versions newest first, and activate version 1.
export async function changeVersion(client: Client, assistantId: string, namespace: string) {
  const updated = await client.assistants.update(assistantId, {
    config: { metadata: { example: namespace, revision: 2 } },
    note: "Use source instructions instead of an override"
  });
  const saved = await client.assistants.getVersions(assistantId, { limit: 10, offset: 0 });
  const older = await client.assistants.getVersions(assistantId, { limit: 1, offset: 1 });
  const selected = await client.assistants.setLatest(assistantId, 1);
  return { updated, saved, older, selected };
}

// Step 4: read the assistant's entry graph and declared schemas, not a preset-specific graph.
export async function describeAssistant(client: Client, assistantId: string) {
  const graph = await client.assistants.getGraph(assistantId, { xray: 1 });
  const schemas = await client.assistants.getSchemas(assistantId);
  return { graph, schemas };
}

// Step 5: run with the assistant explicitly, then search/count and read state/history.
export async function readThread(
  client: Client, threadId: string, assistantId: string, namespace: string
) {
  const run = await client.runs.wait({
    entry: "support", input: "Where is order 42?", preset: { id: assistantId }
  }, { threadId });
  const metadata = { example: namespace };
  const matches = await client.threads.search({
    metadata, limit: 10, offset: 0, sortBy: "createdAt", sortOrder: "asc"
  });
  const total = await client.threads.count({ metadata });
  const state = await client.threads.getState(threadId);
  const history = await client.threads.getHistory(threadId, { limit: 1 });
  const before = history[0]?.checkpoint; // getHistory answers the ThreadState list, newest first, on the page that holds `before`.
  const older = await client.threads.getHistory(threadId, { limit: 2, ...(before === undefined ? {} : { before }) });
  return { run, matches, total, state, history, older };
}

// Step 6: save an actual event id, close, then reattach strictly after that event.
export async function resumeStream(client: Client, runId: string) {
  const first = client.runs.joinStream(runId);
  const received: RemoteStreamPart[] = [];
  let lastEventId: string | undefined;
  try {
    for await (const part of first) {
      received.push(part);
      if (part.id !== undefined) {
        lastEventId = first.lastEventId();
        break;
      }
    }
  } finally { first.close(); }
  if (lastEventId === undefined) throw new Error("The run had no resumable event");
  const next = client.runs.joinStream(runId, { lastEventId });
  const resumed: RemoteStreamPart[] = [];
  try {
    for await (const part of next) resumed.push(part);
  } finally { next.close(); }
  return { lastEventId, received, resumed };
}

// Step 7: pause before support, then cancel and join. A finished run cannot be cancelled.
export async function cancelPaused(client: Client, threadId: string, assistantId: string) {
  const paused = await client.runs.wait({
    entry: "support", input: "Hold this answer.", preset: { id: assistantId },
    breakpoints: { before: ["support"] }
  }, { threadId });
  const before = await client.threads.getState(threadId);
  if (paused.status !== "paused") throw new Error("Expected a breakpoint pause before cancelling");
  const cancelled = await client.runs.cancel(paused.id, "interrupt", { wait: true });
  return { paused, before, cancelled };
}

// Step 8: connect and run the steps, with a fresh metadata namespace on every invocation.
export async function main(
  url = process.env.OMEGA_URL ?? "", token = process.env.OMEGA_TOKEN ?? ""
) {
  const client = new LangGraphClient({ apiUrl: url, apiKey: token });
  const namespace = `langgraph-names-js-${randomUUID()}`;
  const seeded = await seed(client, namespace);
  const assistants = await findAssistants(client, namespace);
  const versions = await changeVersion(client, seeded.assistant.id, namespace);
  const description = await describeAssistant(client, seeded.assistant.id);
  const threads = await readThread(client, seeded.thread.id, seeded.assistant.id, namespace);
  const replay = await resumeStream(client, threads.run.id);
  const cancellation = await cancelPaused(client, seeded.thread.id, seeded.assistant.id);
  return { namespace, seeded, assistants, versions, description, threads, replay, cancellation };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
