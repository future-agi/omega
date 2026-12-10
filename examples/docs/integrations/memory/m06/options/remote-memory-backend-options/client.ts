// The four client options, with the server mounted in-process through memoryHandlerToFetch so no
// port is opened: baseUrl, token, fetch and backendId.
import {
  Bm25MemoryBackend,
  OmegaRemoteMemoryBackend,
  createMemoryBackendHttpHandler,
  memoryHandlerToFetch
} from "@omega/memory";

export async function main() {
  const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "worker-7" });
  const memory = new OmegaRemoteMemoryBackend({
    baseUrl: "http://memory.internal/", // (1)
    token: "worker-7", // (2)
    fetch: memoryHandlerToFetch(handler, "http://memory.internal"), // (3)
    backendId: "fleet-bm25" // (4)
  });
  await memory.store({ content: "Build agents pull images from the internal registry." });
  const hits = await memory.retrieve("which registry do build agents pull from", 1);
  const stats = await memory.stats(); // (5)
  return { backend: memory.backend, hits, stats };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
