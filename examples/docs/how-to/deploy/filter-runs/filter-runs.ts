// Filter a deployed support-bot's runs by status, feedback, entry and creation time, without a model API key.
import { connect, type RemoteAgentClient } from "@omega/sdk";

// Step 1: two answered runs, and thumbs-down feedback on the second (`omega runs feedback add` writes the same).
export async function createRuns(client: RemoteAgentClient, url: string, token: string) {
  const before = new Date();
  const first = await client.runs.wait({ entry: "support", input: "Where is order 42?", preset: null });
  const second = await client.runs.wait({ entry: "support", input: "When does order 43 ship?", preset: null });
  const response = await fetch(`${url}/studio/v1/runs/${encodeURIComponent(second.id)}/feedback`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ key: "thumbs", value: "down" })
  });
  if (response.status !== 201) throw new Error(`feedback was not recorded: HTTP ${response.status}`);
  return { before, runIds: [first.id, second.id] };
}

// Step 2: runs.list sends status, feedback, project and traceId; the server filters before it takes the page.
export async function listRuns(client: RemoteAgentClient) {
  const failed = await client.runs.list({ errorOnly: true, limit: 20 });
  const rated = await client.runs.list({ feedback: { key: "thumbs", value: "down" } });
  return { failed, rated };
}

// Step 3: runs.iterate reads page after page, and applies entryId, since and before to each page.
export async function iterateRuns(client: RemoteAgentClient, since: Date) {
  const recent: string[] = [];
  for await (const run of client.runs.iterate({ entryId: "supp*", since, limit: 1 })) {
    recent.push(run.id);
  }
  const older: string[] = [];
  for await (const run of client.runs.iterate({ before: since })) older.push(run.id);
  return { recent, older };
}

// Step 4: a filter the call cannot apply is refused by name, before any request.
export async function refusedFilter(client: RemoteAgentClient) {
  try {
    await client.runs.list({ entryId: "support" } as Parameters<RemoteAgentClient["runs"]["list"]>[0]);
    return "not refused";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function main(url = process.env.OMEGA_URL!, token = process.env.OMEGA_TOKEN!) {
  const client = connect(url, { token });
  const created = await createRuns(client, url, token);
  const lists = await listRuns(client);
  const pages = await iterateRuns(client, created.before);
  const refusal = await refusedFilter(client);
  return {
    runIds: created.runIds,
    failed: { total: lists.failed.total, ids: lists.failed.runs.map((run) => run.id) },
    rated: { total: lists.rated.total, ids: lists.rated.runs.map((run) => run.id) },
    recent: pages.recent,
    older: pages.older,
    refusal
  };
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(JSON.stringify(await main()));
