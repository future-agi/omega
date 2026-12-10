// Record feedback on a run of a deployed agent: score the run, read the run's feedback back, delete one item.
import { randomUUID } from "node:crypto";
import { connect, type RemoteAgentClient, type RemoteRunFeedbackList } from "@omega/sdk";

// Step 1: connect with the deployment's URL and token.
export function connectTo(url: string, token: string): RemoteAgentClient {
  return connect(url, { token });
}

// Step 2: get a run id first. runs.wait runs the entry to the end and answers the finished run.
export async function startRun(client: RemoteAgentClient, entry: string, input: string): Promise<string> {
  const run = await client.runs.wait({ entry, input });
  return run.id;
}

// Step 3: store a judgement on a run. One idempotency key per judgement: a retry with it stores one item.
export function score(client: RemoteAgentClient, runId: string) {
  return client.runs.feedback.create(
    runId,
    { key: "correctness", score: 1, comment: "The answer names the right order." },
    { idempotencyKey: randomUUID() }
  );
}

// Step 4: read a run's feedback by key, newest first, then delete the item you wrote.
export async function review(client: RemoteAgentClient, runId: string, feedbackId: string) {
  const page = await client.runs.feedback.list(runId, { key: "correctness", limit: 10 });
  const deleted = await client.runs.feedback.delete(runId, feedbackId);
  return { page, deleted };
}

// Step 5: a page answers { protocol, feedback, nextCursor }; pass nextCursor back as cursor. It is null on the last page.
export async function nextPage(client: RemoteAgentClient, runId: string, page: RemoteRunFeedbackList) {
  if (page.nextCursor === null) return undefined;
  return client.runs.feedback.list(runId, { key: "correctness", limit: 10, cursor: page.nextCursor });
}

export async function main(
  url = process.env.OMEGA_URL ?? "",
  token = process.env.OMEGA_TOKEN ?? "",
  runId = process.env.OMEGA_RUN_ID ?? ""
) {
  const client = connectTo(url, token);
  const stored = await score(client, runId);
  const { page, deleted } = await review(client, runId, stored.id);
  return { stored, page, next: await nextPage(client, runId, page), deleted };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
