// A gateway in front of the memory handler: only the gateway holds the handler's token, and it names each
// checked user's tenant in a header. authorize returns that tenant, so each tenant's requests run on its own
// backend. The handler is called in-process, the way a gateway forwards a request, so no port is opened.
import { Bm25MemoryBackend, createMemoryBackendHttpHandler } from "@omega/memory";

export async function main() {
  const handler = createMemoryBackendHttpHandler(() => new Bm25MemoryBackend(), { // (1)
    token: "gateway-token", // (2)
    authorize: (req) => {
      const tenant = req.headers?.["x-tenant"];
      return tenant === "acme" || tenant === "globex" ? { tenant } : false; // (3)
    }
  });
  const forward = (tenant: string, path: string, body: unknown) =>
    handler({ method: "POST", path, body, headers: { authorization: "Bearer gateway-token", "x-tenant": tenant } });
  const stored = await forward("acme", "/memory/store", { item: { content: "Acme refunds purchases within 30 days." } });
  const { id } = stored.body as { id: string };
  return {
    acme: await forward("acme", "/memory/retrieve", { query: "refunds", k: 5 }), // (4)
    globex: await forward("globex", "/memory/retrieve", { query: "refunds", k: 5 }), // (5)
    globexForgets: await forward("globex", "/memory/forget", { id }), // (6)
    unknownTenant: await forward("initech", "/memory/stats", {}) // (7)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
