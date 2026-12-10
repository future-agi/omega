// The graph provider of serve-a-graph.ts as a server process of its own: it serves the release-notes
// workflow on PORT, requires the bearer token in PROVIDER_TOKEN, keeps runs in the file store at STORE,
// and prints "ready" once it listens.
//   PORT=4100 STORE=.omega/release-runs PROVIDER_TOKEN=$(openssl rand -hex 32) node --import tsx examples/docs/integrations/ix2/workflow-providers/provider-server.ts
import { FileWorkflowRunStore } from "@omega/core";
import { startOmegaGraphWorkflowRuntimeProvider } from "@omega/workflow-graph-provider";
import { releaseNotes } from "./serve-a-graph.ts";

export async function main(env = process.env) {
  if (env.PROVIDER_TOKEN === undefined) throw new Error("Set PROVIDER_TOKEN: the bearer token callers send.");
  const provider = await startOmegaGraphWorkflowRuntimeProvider({
    id: "release-notes-flow",
    workflow: releaseNotes,
    workflowStore: new FileWorkflowRunStore(env.STORE ?? ".omega/release-runs"), // (1)
    port: Number(env.PORT ?? 4100), // (2)
    token: env.PROVIDER_TOKEN // (3)
  });
  process.stdout.write(`ready ${provider.manifest.endpoint}\n`);
  return provider;
}

if (process.argv[1] === import.meta.filename) await main();
