// tenantTokens with a backend per tenant: each tenant's token reaches only that tenant's backend. The
// handler is mounted in-process through memoryHandlerToFetch, so no port is opened.
import {
  Bm25MemoryBackend,
  OmegaRemoteMemoryBackend,
  createMemoryBackendHttpHandler,
  memoryHandlerToFetch
} from "@omega/memory";

export async function main() {
  const handler = createMemoryBackendHttpHandler(() => new Bm25MemoryBackend(), { // (1)
    tenantTokens: { acme: "acme-token", globex: "globex-token" } // (2)
  });
  const fetch = memoryHandlerToFetch(handler, "http://memory.internal");
  const acme = new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.internal", token: "acme-token", fetch });
  const globex = new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.internal", token: "globex-token", fetch });
  const record = await acme.store({ content: "Acme refunds purchases within 30 days." });
  return {
    acme: await acme.retrieve("refunds", 5), // (3)
    globex: await globex.retrieve("refunds", 5), // (4)
    globexForgets: await globex.forget(record.id), // (5)
    globexCount: (await globex.stats()).count // (6)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
