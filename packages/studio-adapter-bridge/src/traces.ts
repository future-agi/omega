import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { localOnlyFetch, resolveFutureAgiTracingConfig } from "@omega/core";

export interface BridgeTraceStats { accepted: number; forwarded: number; dropped: number }
export interface BridgeTraceRelay {
  readonly environment: Record<string, string>;
  readonly hidden: readonly string[];
  stats(): BridgeTraceStats;
  close(): void;
}
const CAPABILITY = "x-bridge-trace-token", MAX_BYTES = 1_048_576, MAX_PENDING = 4, DEADLINE = 2_000;

export async function startBridgeTraceRelay(environment: Readonly<Record<string, string | undefined>>): Promise<BridgeTraceRelay | undefined> {
  if (!environment.FI_API_KEY?.trim() || !environment.FI_SECRET_KEY?.trim()) return undefined;
  const counts = { accepted: 0, forwarded: 0, dropped: 0 };
  const disabled: BridgeTraceRelay = {
    environment: { OTEL_EXPORTER_OTLP_ENDPOINT: "", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "",
      OTEL_EXPORTER_OTLP_HEADERS: "", OTEL_EXPORTER_OTLP_TRACES_HEADERS: "" },
    hidden: [], stats: () => ({ ...counts }), close: () => {}
  };
  let config: ReturnType<typeof resolveFutureAgiTracingConfig>;
  try { config = resolveFutureAgiTracingConfig(environment); }
  catch { counts.dropped++; return disabled; }
  if (!config || !config.captureContent) return disabled;
  let upstream: URL;
  try {
    upstream = new URL(config.url);
    if (upstream.username || upstream.password || upstream.search || upstream.hash ||
        !(upstream.protocol === "https:" || upstream.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(upstream.hostname))) throw new Error();
  } catch { counts.dropped++; return disabled; }
  const destination = upstream.href, apiKey = config.apiKey, secretKey = config.secretKey;
  const capability = randomBytes(32).toString("hex"), pending = new Set<AbortController>();
  let closed = false;
  const server = createServer({ maxHeaderSize: 8_192, connectionsCheckingInterval: 250 }, (req, res) => {
    const reject = (status: number) => {
      counts.dropped++;
      if (!res.headersSent && !res.destroyed) { res.writeHead(status, { Connection: "close" }); res.end(); }
      req.resume();
    };
    res.on("error", () => {});
    req.on("error", () => {});
    const caps = req.rawHeaders.filter((name, i) => i % 2 === 0 && name.toLowerCase() === CAPABILITY);
    const presented = req.headers[CAPABILITY], type = req.headers["content-type"], encoding = req.headers["content-encoding"];
    if (closed || caps.length !== 1 || typeof presented !== "string" || !/^[a-f0-9]{64}$/.test(presented) ||
        !timingSafeEqual(Buffer.from(presented), Buffer.from(capability))) { reject(401); return; }
    if (req.method !== "POST" || (Object.hasOwn(req, "url") ? req.url : undefined) !== "/v1/traces") { reject(404); return; }
    if ((type !== "application/json" && type !== "application/x-protobuf") ||
        (encoding !== undefined && encoding !== "identity")) { reject(415); return; }
    if (pending.size >= MAX_PENDING) { reject(429); return; }
    if (Number(req.headers["content-length"] ?? 0) > MAX_BYTES) { reject(413); return; }
    const controller = new AbortController();
    pending.add(controller);
    const timer = setTimeout(() => { controller.abort(); req.destroy(); }, DEADLINE);
    timer.unref();
    void (async () => {
      try {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BYTES) { reject(413); return; }
          chunks.push(chunk);
        }
        if (closed || controller.signal.aborted) { reject(503); return; }
        counts.accepted++;
        res.writeHead(202, { Connection: "close" }); res.end();
        const response = await localOnlyFetch(fetch, "Trace export")(destination, { method: "POST", redirect: "error", signal: controller.signal,
          headers: { "Content-Type": type, "X-Api-Key": apiKey, "X-Secret-Key": secretKey }, body: Buffer.concat(chunks) });
        await response.body?.cancel();
        if (response.ok) counts.forwarded++; else counts.dropped++;
      } catch { reject(503); }
      finally { clearTimeout(timer); pending.delete(controller); }
    })();
  });
  server.maxConnections = 16;
  server.headersTimeout = DEADLINE;
  server.requestTimeout = DEADLINE;
  server.setTimeout(DEADLINE, socket => socket.destroy());
  server.on("drop", () => { counts.dropped++; });
  server.on("clientError", (_error, socket) => { counts.dropped++; socket.destroy(); });
  server.on("error", () => { counts.dropped++; });
  const close = () => {
    if (closed) return;
    closed = true;
    for (const controller of pending) controller.abort();
    server.close(); server.closeAllConnections();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
  } catch { close(); return disabled; }
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string") { counts.dropped++; close(); return disabled; }
  const endpoint = `http://127.0.0.1:${address.port}`, headers = `${CAPABILITY}=${capability}`;
  return { environment: {
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `${endpoint}/v1/traces`,
    OTEL_EXPORTER_OTLP_HEADERS: headers, OTEL_EXPORTER_OTLP_TRACES_HEADERS: headers,
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf", OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf"
  }, hidden: [capability], stats: () => ({ ...counts }), close };
}
