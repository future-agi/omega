// Page, filter and count records on a deployed support-bot, without a model API key.
import { randomUUID } from "node:crypto";
import { connect, type RemoteAgentClient } from "@omega/sdk";

// Step 1: create a small, namespaced set. A fresh namespace keeps repeated runs independent.
export async function createRecords(client: RemoteAgentClient, namespace: string) {
  const metadata = { example: namespace };
  const threadIds: string[] = [], runIds: string[] = [];
  const cronIds: string[] = [], assistantIds: string[] = [];
  for (const name of ["Page 1", "Page 2", "Page 3"]) {
    const thread = await client.threads.create({ entryId: "support", name, metadata });
    threadIds.push(thread.id);
  }
  const threadId = threadIds[0]!;
  for (const input of ["Where is order 42?", "When does order 43 ship?"]) {
    const run = await client.runs.wait(
      { entry: "support", input, preset: null }, { threadId }
    );
    runIds.push(run.id);
  }
  // A different status makes it clear that runs.list filters BEFORE taking its page.
  const paused = await client.runs.wait({
    entry: "support", input: "Wait before answering", preset: null,
    breakpoints: { before: ["support"] }
  }, { threadId });
  runIds.push(paused.id);
  // Schedule an hour ahead, then pause each cron; these examples do not need scheduled runs.
  const later = new Date(Date.now() + 3_600_000);
  const schedule = `${later.getUTCMinutes()} ${later.getUTCHours()} * * *`;
  for (const owner of [threadId, threadId, threadIds[1]!]) {
    const cron = await client.crons.createForThread(owner, {
      entry: "support", input: "Check shipping", preset: null, metadata,
      schedule, timezone: "UTC"
    });
    await client.crons.pause(cron.id);
    cronIds.push(cron.id);
  }
  for (const name of ["Support orders", "Support returns", "Other questions"]) {
    const assistant = await client.assistants.create("support", { name, config: { metadata } });
    assistantIds.push(assistant.id);
  }
  return { threadIds, runIds, cronIds, assistantIds };
}

// Step 2: runs.list sends status, limit and offset; the server filters BEFORE taking the page.
export async function pageRuns(client: RemoteAgentClient, threadId: string) {
  const all = await client.runs.list({ threadId }); // No options: no default page.
  const filter = { threadId, status: "succeeded" as const, limit: 1 };
  const first = await client.runs.list({ ...filter, offset: 0 });
  const second = await client.runs.list({ ...filter, offset: 1 });
  const beyond = await client.runs.list({ ...filter, offset: 2 });
  const failed = await client.runs.list({ threadId, status: "failed", limit: 10, offset: 0 });
  // Each filtered page's total counts matches before paging (2), as this local count does.
  const succeededCount = all.runs.filter((run) => run.status === "succeeded").length;
  return { all, first, second, beyond, failed, succeededCount };
}

// Step 3: threads filter and page on the server. total counts matches BEFORE pagination.
export async function pageThreads(client: RemoteAgentClient, namespace: string) {
  const metadata = { example: namespace };
  const filter = { metadata, sort: "name" as const, order: "asc" as const, limit: 2 };
  const first = await client.threads.list({ ...filter, offset: 0 });
  const second = await client.threads.list({ ...filter, offset: 2 });
  const total = await client.threads.count({ metadata }); // 3, not the first page's length (2).
  const idle = await client.threads.list({ ...filter, status: "idle" });
  const idleCount = await client.threads.count({ metadata, status: "idle" }); // 2, not paused.
  return { first, second, total, idle, idleCount };
}

// Step 4: the server filters, pages and counts crons. Scope by thread, not by deployment-wide totals.
export async function pageCrons(client: RemoteAgentClient, threadId: string, emptyThread: string) {
  const filter = { entry: "support", threadId };
  const first = await client.crons.search({ ...filter, limit: 1, offset: 0 });
  const second = await client.crons.search({ ...filter, limit: 1, offset: 1 });
  const beyond = await client.crons.search({ ...filter, limit: 1, offset: 2 });
  const total = await client.crons.count(filter); // 2; count has no pagination options.
  const emptyCount = await client.crons.count({ entry: "support", threadId: emptyThread });
  return { first, second, beyond, total, emptyCount };
}

// Step 5: assistants filter the active version's metadata and a case-insensitive name substring.
export async function pageAssistants(client: RemoteAgentClient, namespace: string) {
  const filter = { entry: "support", metadata: { example: namespace }, name: "Support" };
  const first = await client.assistants.search({ ...filter, limit: 1, offset: 0 });
  const second = await client.assistants.search({ ...filter, limit: 1, offset: 1 });
  const beyond = await client.assistants.search({ ...filter, limit: 1, offset: 2 });
  const total = await client.assistants.count(filter); // 2 out of our 3 assistants.
  const lowercaseCount = await client.assistants.count({ ...filter, name: "support" }); // 2: the case does not matter.
  // The server filters, sorts, pages and counts: search and count each make one request here.
  return { first, second, beyond, total, lowercaseCount };
}

// Step 6: run all steps. Records remain so you can inspect them; crons remain paused.
export async function main(
  url = process.env.OMEGA_URL ?? "",
  token = process.env.OMEGA_TOKEN ?? "",
  namespace = `page-and-count-js-${randomUUID()}`
) {
  const client = connect(url, { token });
  const created = await createRecords(client, namespace);
  const runs = await pageRuns(client, created.threadIds[0]!);
  const threads = await pageThreads(client, namespace);
  const crons = await pageCrons(client, created.threadIds[0]!, created.threadIds[2]!);
  const assistants = await pageAssistants(client, namespace);
  return { namespace, created, runs, threads, crons, assistants };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
