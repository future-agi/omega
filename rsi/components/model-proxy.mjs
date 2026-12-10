// The host-side model proxy for the behaviour sandbox (fi-security B2): a sandboxed canary has no network sockets at all (AF_UNIX stream
// only, r3); the one thing it can talk to is a unix socket in its temp dir, and that socket is this proxy (`socketPath`, started by the
// harness through runSandboxed's `modelStub` hook). Without `socketPath` it listens on a loopback TCP port, for host-side use and tests only. It forwards only to its one https upstream, only on an allowlist of exact paths, with the
// credential added HERE (the sandbox's environment is empty and never sees it), and caps request size, reply size and count.
// Nothing about a request except its body is passed on: the caller's own authorization, host and cookie headers are dropped.
import { createServer } from "node:http";
import { chmodSync } from "node:fs";

const REFUSED = Object.freeze({ path: 403, method: 403, tooLarge: 413, budget: 429, upstream: 502 });

function checkedUpstream(value) {
  let url;
  try { url = new URL(String(value)); } catch { throw new Error("upstream must be an https URL"); }
  if (url.protocol !== "https:" || url.hostname === "" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
    throw new Error("upstream must be an https URL without credentials, query or fragment");
  return url.origin + url.pathname.replace(/\/+$/u, "");
}

/**
 * Start the proxy on the unix socket `socketPath` (mode 0600) or, without one, on 127.0.0.1 (a free port). `credential` is { header,
 * value } and stays in this process. `fetchImpl` is a test seam (default: global fetch). Resolves to { host, port, socketPath, stats(),
 * close() }; stats never carry the credential.
 */
export async function startModelProxy({
  socketPath = undefined, upstream, allowPaths, credential, fetchImpl = fetch, maxRequestBytes = 1024 * 1024, maxResponseBytes = 8 * 1024 * 1024, maxRequests = 500, timeoutMs = 120_000
} = {}) {
  const base = checkedUpstream(upstream);
  const paths = new Set(Array.isArray(allowPaths) ? allowPaths : []);
  if (paths.size === 0 || [...paths].some((path) => typeof path !== "string" || !path.startsWith("/") || /[?#%]|\/\.\.?(\/|$)|\/\//u.test(path))) throw new Error("allowPaths must be exact absolute paths");
  if (credential !== undefined && (typeof credential.header !== "string" || typeof credential.value !== "string")) throw new Error("credential must be { header, value }");
  const counts = { requests: 0, forwarded: 0, refused: 0 };
  const refuse = (res, status) => { counts.refused += 1; res.writeHead(status, { "content-type": "text/plain" }); res.end(String(status)); };

  const server = createServer((req, res) => {
    // The request target must be exactly an allowed path: no query, no encoding, no traversal, no absolute URL.
    const target = req.url ?? "";
    if (!paths.has(target)) return refuse(res, REFUSED.path);
    if (req.method !== "POST" && req.method !== "GET") return refuse(res, REFUSED.method);
    if (counts.requests >= maxRequests) return refuse(res, REFUSED.budget);
    counts.requests += 1;
    const chunks = [];
    let size = 0, over = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxRequestBytes) { over = true; chunks.length = 0; return; }
      if (!over) chunks.push(chunk);
    });
    req.on("end", async () => {
      if (over) return refuse(res, REFUSED.tooLarge);
      const headers = {};
      const type = req.headers["content-type"];
      if (typeof type === "string") headers["content-type"] = type;
      if (credential !== undefined) headers[credential.header.toLowerCase()] = credential.value;
      try {
        const reply = await fetchImpl(base + target, { method: req.method, headers, ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}), redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
        const body = Buffer.from(await reply.arrayBuffer());
        if (body.length > maxResponseBytes) return refuse(res, REFUSED.upstream);
        counts.forwarded += 1;
        res.writeHead(reply.status, { "content-type": reply.headers.get("content-type") ?? "application/octet-stream" });
        res.end(body);
      } catch { refuse(res, REFUSED.upstream); }
    });
    req.on("error", () => refuse(res, REFUSED.upstream));
  });
  if (socketPath !== undefined && (typeof socketPath !== "string" || !socketPath.startsWith("/"))) throw new Error("socketPath must be an absolute path");
  await new Promise((done, fail) => { server.once("error", fail); if (socketPath === undefined) server.listen(0, "127.0.0.1", done); else server.listen(socketPath, done); });
  if (socketPath !== undefined) chmodSync(socketPath, 0o600);
  const port = socketPath === undefined ? server.address().port : undefined;
  return {
    host: socketPath === undefined ? "127.0.0.1" : undefined, port, socketPath,
    stats: () => ({ ...counts }),
    close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); })
  };
}
