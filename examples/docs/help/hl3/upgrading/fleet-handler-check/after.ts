import {
  OmegaRemoteModelPool,
  createEvolutionaryModelPool,
  createModelPoolHttpHandler,
  modelPoolHandlerToFetch
} from "@omega/core";

export async function main() {
  const handler = createModelPoolHttpHandler(createEvolutionaryModelPool(["model-a", "model-b"]), { token: "worker-7", tenantId: "acme", authorize: () => ({ tenantId: "acme" }) });
  const fetch = modelPoolHandlerToFetch(handler, "http://models.internal");
  const node = new OmegaRemoteModelPool({ baseUrl: "http://models.internal", token: "worker-7", fetch });
  await node.recordOutcome("model-a", 1);
  return (await node.models()).length; // expects 2
}

if (process.argv[1] === import.meta.filename) console.log(await main());
