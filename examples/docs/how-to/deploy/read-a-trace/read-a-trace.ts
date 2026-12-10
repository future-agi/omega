import { randomBytes } from "node:crypto";
import { connect, type RemoteAgentClient, type RemoteTrace } from "@omega/sdk";

// Step 1: send the trace context of your own request with every call, so the runs share its trace id.
export function connectInTrace(url: string, token: string, traceId: string): RemoteAgentClient {
  return connect(url, { token, defaultHeaders: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` } });
}

// Step 2: start two runs in the trace, then run the first one again; the repeat is a child of the first run.
export async function startRuns(client: RemoteAgentClient) {
  const first = await client.runs.wait({ entry: "support", input: "Where is order 42?", preset: null });
  const again = await client.runs.rerun(first.id);
  const second = await client.runs.wait({ entry: "support", input: "When does order 43 ship?", preset: null });
  return { first, again, second };
}

// Step 3: read the whole trace by its id.
export function readTrace(client: RemoteAgentClient, traceId: string): Promise<RemoteTrace> {
  return client.traces.get(traceId);
}

// Step 4: print the tree, each run under the run it came from.
export function outline(trace: RemoteTrace): string[] {
  const depth = new Map<string, number>();
  return [...trace.walk()].map((node) => {
    const level = node.parentId === null ? 0 : (depth.get(node.parentId) ?? -1) + 1;
    depth.set(node.run.id, level);
    return `${"  ".repeat(level)}${node.run.id} ${node.run.status}`;
  });
}

// Step 5: run all steps.
export async function main(url = process.env.OMEGA_URL ?? "", token = process.env.OMEGA_TOKEN ?? "", traceId = randomBytes(16).toString("hex")) {
  const client = connectInTrace(url, token, traceId);
  const started = await startRuns(client);
  const trace = await readTrace(client, traceId);
  return { traceId, started, outline: outline(trace), runs: trace.nodes.length, roots: trace.roots.length };
}

if (process.argv[1] === import.meta.filename) console.log((await main()).outline.join("\n"));
