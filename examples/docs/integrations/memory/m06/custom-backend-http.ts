// One memory server, many clients: the server wraps an OmegaMemoryBackend in the HTTP handler,
// and each client is an OmegaRemoteMemoryBackend pointed at it with the server's token.
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import {
  Bm25MemoryBackend,
  OmegaRemoteMemoryBackend,
  createMemoryBackendHttpHandler,
  type OmegaMemoryBackend
} from "@omega/memory";

// A request that fails, say because its caller hangs up, gets 500 and the server goes on. Node logs no reason: catch and log what you need.
EventEmitter.captureRejections = true;

export async function serve(backend: OmegaMemoryBackend, token: string) {
  const handler = createMemoryBackendHttpHandler(backend, { token }); // (1)
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    let body: unknown;
    try {
      body = text === "" ? {} : JSON.parse(text);
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "the request body is not JSON" }));
      return;
    }
    const headers = { authorization: req.headers.authorization }; // (2)
    const reply = await handler({ method: req.method ?? "POST", path: req.url ?? "/", body, headers });
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { server, url: `http://127.0.0.1:${port}` };
}

export async function main() {
  const token = randomBytes(32).toString("hex"); // (3)
  const { server, url } = await serve(new Bm25MemoryBackend(), token);
  const memory = new OmegaRemoteMemoryBackend({ baseUrl: url, token }); // (4)
  await memory.store({ content: "The staging database restarts at 02:00 UTC.", tags: ["ops"] });
  await memory.store({ content: "Release notes go out every Friday.", tags: ["comms"] });
  const hits = await memory.retrieve("when does the staging database restart", 3); // (5)
  for (const hit of hits) console.log(`${hit.score.toFixed(3)} ${hit.content}`);

  server.close();
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
