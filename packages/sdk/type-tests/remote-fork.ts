import type { RemoteAgentClient, RemoteForkPatch, RemoteForkRequest, RemoteForkStatePatchOperation } from "../src/index.js";

// Compiled by `pnpm --filter @omega/sdk typecheck` (tsconfig.type-tests.json), not run: fails the typecheck when the package
// entry stops exporting the fork request, patch envelope or state-patch types, or their shapes drift.
async function forkFromCheckpoint(client: RemoteAgentClient) {
  const legacy = {
    checkpointId: "cp",
    patch: [{ nodeId: "draft", op: "replace", path: "/text", value: "Shorter." }]
  } satisfies RemoteForkRequest;
  const contribution = { channel: "count", update: 2 } satisfies RemoteForkStatePatchOperation;
  const patch = { state: [contribution] } satisfies RemoteForkPatch;
  const envelope = { checkpointId: "cp", patch } satisfies RemoteForkRequest;

  const mixedPatch = { nodes: legacy.patch, state: [contribution] } satisfies RemoteForkPatch;
  const mixed = { checkpointId: "cp", patch: mixedPatch } satisfies RemoteForkRequest;
  await client.runs.previewFork("run", mixed);
  await client.runs.fork("run", mixed);
  await client.runs.previewFork("run", legacy);
  await client.runs.fork("run", legacy);
  await client.runs.previewFork("run", envelope);
  await client.runs.fork("run", envelope);
}
