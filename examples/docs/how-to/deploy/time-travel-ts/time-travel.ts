// Go back in time on a deployed agent from TypeScript: type its state, read a run's checkpoints,
// fork from an earlier one, read the graph, and write the thread's state.
import { connect, remoteGraph, type RemoteAgentClient } from "@omega/sdk";

// Step 1: name the state the support entry keeps, then run it once on a new thread.
export type SupportState = {
  input: string;
  nodes: { support?: { content: string } };
};
type Client = RemoteAgentClient<SupportState>;

export async function runOnce(client: Client) {
  const thread = await client.threads.create();
  const run = await client.runs.wait(
    { entry: "support", input: "Where is order 42?" },
    { threadId: thread.id }
  );
  console.log("ran", run.status);
  return { threadId: thread.id, run };
}

// Step 2: read the run's checkpoints, newest first, a page at a time.
export async function readCheckpoints(client: Client, runId: string) {
  const first = await client.runs.checkpoints(runId);
  const items = [...first.items];
  for (let before = first.before; before !== null; ) {
    const page = await client.runs.checkpoints(runId, { before });
    items.push(...page.items);
    before = page.before;
  }
  const newest = items[0]?.checkpoint.id;
  const oldest = items.at(-1)?.checkpoint.id; // (1)
  if (typeof newest !== "string" || typeof oldest !== "string") throw new Error("No checkpoints");
  console.log(`${items.length} checkpoints`);
  return { newest, oldest };
}

// Step 3: preview a replay from the oldest checkpoint, then start it as a new run.
export async function forkFromOldest(client: Client, runId: string, oldest: string) {
  const preview = await client.runs.previewFork(runId, { checkpointId: oldest }); // (1)
  console.log(preview.plan.kind, "from step", preview.plan.step, "runs", preview.plan.frontier);
  const forked = await client.runs.fork(runId, { checkpointId: oldest, reason: "Answer again" });
  console.log("forked", forked.run.status);
  return { preview, forked };
}

// Step 4: read the entry's graph, and take the agent's node id to write as.
export async function agentNodeId(client: Client) {
  const graph = await remoteGraph(client, { entry: "support" }).getGraph({}, { xray: true });
  console.log(graph.nodes.map((node) => `${node.id} (${node.kind})`).join(", "));
  const agent = graph.nodes.find((node) => node.kind === "agent");
  if (agent === undefined) throw new Error("The entry has no agent node");
  return { graph, asNode: agent.id };
}

// Step 5: write the agent's reply at the thread's newest writable checkpoint.
export async function writeState(client: Client, threadId: string, asNode: string) {
  const written = await client.threads.updateState(
    threadId,
    { content: "Order 42 ships on Monday." },
    { asNode, reason: "Correct the shipping day" } // (1)
  );
  const reply = written.state.values?.nodes.support?.content; // (2)
  console.log(written.run.status, "before", written.state.next, reply);
  return written;
}

// Step 6: write and read the thread's state through a remote graph.
export async function writeThroughGraph(client: Client, threadId: string, asNode: string) {
  const graph = remoteGraph(client, { entry: "support" });
  const thread = { configurable: { thread_id: threadId } };
  const config = await graph.updateState(thread, { content: "Order 42 ships on Tuesday." }, asNode);
  const { values, next } = await graph.getState(thread); // (1)
  console.log("wrote", config.configurable?.run_id, "before", next, values?.nodes.support?.content);
  return { config, values };
}

// Step 7: connect with the deployment's URL, token and state type, then run the steps.
export async function main(
  url = process.env.SUPPORT_BOT_URL ?? "",
  token = process.env.SUPPORT_BOT_TOKEN ?? ""
) {
  const client = connect<SupportState>(url, { token });
  const { threadId, run } = await runOnce(client);
  const { newest, oldest } = await readCheckpoints(client, run.id);
  const { preview, forked } = await forkFromOldest(client, run.id, oldest);
  const { graph, asNode } = await agentNodeId(client);
  const written = await writeState(client, threadId, asNode);
  const viaGraph = await writeThroughGraph(client, threadId, asNode);
  return { threadId, run, newest, oldest, preview, forked, graph, asNode, written, viaGraph };
}

if (process.argv[1] === import.meta.filename) await main();
