import {
  Bm25MemoryBackend,
  OmegaRemoteMemoryBackend,
  createMemoryBackendHttpHandler,
  memoryHandlerToFetch
} from "@omega/memory";

export async function main() {
  const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "worker-7" });
  const fetch = memoryHandlerToFetch(handler, "http://memory.internal");
  const memory = new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.internal", token: "worker-7", fetch });
  await memory.store({ content: "Build agents pull images from the internal registry." });
  return (await memory.retrieve("which registry do build agents pull from", 1)).length; // expects 1
}

if (process.argv[1] === import.meta.filename) console.log(await main());
