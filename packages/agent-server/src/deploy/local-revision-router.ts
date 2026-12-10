import { createServer, get, type ClientRequest, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";

export interface LocalRevisionTarget {
  readonly name: string;
  readonly revision: number;
  readonly port: number;
}

/** Anonymous, bounded stateless fixtures only; the caller owns every backend's lifetime. */
export async function createLocalRevisionRouter(name: string, port = 0) {
  if (!name || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid listener");
  let generation = 0;
  let current: Readonly<LocalRevisionTarget> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const counts = new Map<string, number>();
  const pending = new Set<ClientRequest>();
  const sockets = new Set<Socket>();
  // Numbers first: neither number contains ":", so the free-form name cannot collide.
  const key = (target: LocalRevisionTarget) => `${String(target.revision)}:${String(target.port)}:${String(target.name)}`;
  const boundedGet = (backendPort: number, path: string, ms: number,
    receive: (response: IncomingMessage) => void, fail: (error: Error) => void) => {
    const request = get({ host: "127.0.0.1", port: backendPort, path, agent: false }, receive);
    pending.add(request);
    const timer = setTimeout(() => request.destroy(new Error("Request deadline exceeded")), ms);
    const cleanup = () => { clearTimeout(timer); pending.delete(request); };
    request.once("close", cleanup);
    request.once("error", fail);
    request.once("upgrade", (_response, socket) => {
      socket.destroy();
      cleanup();
      fail(new Error("Backend upgrade unsupported"));
    });
    return request;
  };
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 5_000 }, (req, res) => {
    const url = Object.hasOwn(req, "url") ? req.url : undefined;
    if (req.method !== "GET" || !/^\/(health|fixture\/[A-Za-z0-9_-]{1,64})$/.test(url ?? "") ||
      Object.keys(req.headers).some((header) => !["host", "connection", "accept", "user-agent"].includes(header))) {
      res.writeHead(400, { connection: "close" }).end();
      return;
    }
    const target = current;
    if (closed || !target) { res.writeHead(503).end(); return; }
    const id = key(target);
    counts.set(id, (counts.get(id) ?? 0) + 1);
    let settled = false;
    let upstream: ClientRequest | undefined;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      const remaining = counts.get(id)! - 1;
      if (remaining) counts.set(id, remaining);
      else counts.delete(id);
      upstream?.destroy();
    };
    const fail = () => {
      if (settled || res.writableEnded) return;
      if (res.headersSent) {
        settle();
        res.destroy();
      } else res.writeHead(502).end();
    };
    const deadline = setTimeout(() => res.destroy(), 30_000);
    res.once("finish", settle).once("close", settle).once("error", settle);
    req.once("error", fail);
    upstream = boundedGet(target.port, url!, 30_000, (source) => {
      source.once("error", fail);
      if (source.statusCode !== 200) { source.destroy(); fail(); return; }
      const contentType = source.headers["content-type"];
      res.writeHead(200, contentType ? { "content-type": contentType } : {});
      let bytes = 0;
      source.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1_048_576) { upstream?.destroy(); fail(); }
      });
      source.pipe(res);
    }, fail);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (_req, socket) => socket.destroy());
  server.on("connect", (_req, socket) => socket.destroy());
  server.setTimeout(30_000, (socket) => socket.destroy());
  server.keepAliveTimeout = 1_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const listenerPort = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${listenerPort}`,
    get generation() { return generation; },
    get current() { return current; },
    activeRequests(target: LocalRevisionTarget) { return counts.get(key(target)) ?? 0; },
    async switchTo(candidate: LocalRevisionTarget, expectedGeneration: number) {
      if (closed) throw new Error("Router closed");
      const target = Object.freeze({ name: candidate.name, revision: candidate.revision, port: candidate.port });
      if (expectedGeneration !== generation || generation === Number.MAX_SAFE_INTEGER) throw new Error("Stale generation");
      if (target.name !== name || !Number.isSafeInteger(target.revision) || target.revision < 1 ||
        !Number.isInteger(target.port) || target.port < 1 || target.port > 65535 || target.port === listenerPort) {
        throw new Error("Invalid candidate");
      }
      await new Promise<void>((resolve, reject) => {
        const probe = boundedGet(target.port, "/health", 2_000, (response) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          response.once("error", reject);
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 4096) { reject(new Error("Readiness body too large")); probe.destroy(); }
            else chunks.push(chunk);
          });
          response.once("end", () => {
            try {
              const health = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              const status = health !== null && typeof health === "object" && Object.hasOwn(health, "status") ? health.status : undefined;
              if (response.statusCode !== 200 || status !== "ok" || health.worker !== "ready" ||
                health.deployment?.name !== target.name || health.deployment?.revision !== target.revision) {
                throw new Error("Candidate not ready for this identity");
              }
              resolve();
            } catch (error) { reject(error); }
          });
        }, reject);
      });
      if (closed) throw new Error("Router closed");
      if (expectedGeneration !== generation) throw new Error("Stale generation");
      current = target;
      return ++generation;
    },
    close() {
      closed = true;
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const request of pending) request.destroy(new Error("Router closed"));
        for (const socket of sockets) socket.destroy();
      });
      return closing;
    }
  };
}
