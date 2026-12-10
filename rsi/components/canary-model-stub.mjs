// The scripted model endpoint for a sandboxed canary (lead ruling 3; fi-security conditions on it; r3 choice (b)). It runs in the HARNESS,
// outside the sandbox, and is started and stopped there. It listens on exactly ONE unix socket, in the run's own temp dir (the one path the
// sandbox may connect to): there is no TCP address or port for a public host to be reached on. It forwards nothing anywhere, answers the same
// fixed bytes to every request whatever it says, and keeps only counts and sizes: never a request body, header or path.
import { chmodSync } from "node:fs";
import { createServer } from "node:http";

/** { socketPath, server, stats() -> { requests, requestBytes, responseBytes }, close() }. `reply` is the fixed JSON reply text; `socketPath` is absolute. */
export async function startCanaryModelStub({ reply = "ok", socketPath } = {}) {
  if (typeof socketPath !== "string" || !socketPath.startsWith("/")) throw new Error("the stub listens on one absolute unix socket path");
  const body = Buffer.from(JSON.stringify({ reply: String(reply) }));
  const counts = { requests: 0, requestBytes: 0, responseBytes: 0 };
  const server = createServer((req, res) => {
    counts.requests += 1;
    req.on("data", (chunk) => { counts.requestBytes += chunk.length; });
    req.on("end", () => {
      counts.responseBytes += body.length;
      res.writeHead(200, { "content-type": "application/json", "content-length": String(body.length) });
      res.end(body);
    });
  });
  await new Promise((done, fail) => { server.once("error", fail); server.listen(socketPath, done); });
  chmodSync(socketPath, 0o600);
  return {
    socketPath, server,
    stats: () => ({ ...counts }),
    close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); })
  };
}
