import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startAgentServer, type AgentServerHandle } from "@omega/agent-server";

type Attribute = { key: string; value: { stringValue?: string } };
type Resource = { attributes: Attribute[] };
type Span = { name: string; attributes: Attribute[]; status: { code: number } };
type Metric = {
  name: string;
  sum?: { isMonotonic: boolean; aggregationTemporality: number; dataPoints: { asDouble: number }[] };
};
type Payload = {
  resourceSpans?: { resource: Resource; scopeSpans: { spans: Span[] }[] }[];
  resourceMetrics?: { resource: Resource; scopeMetrics: { metrics: Metric[] }[] }[];
};
type Delivery = { path: string; contentType: string; headersValid: boolean; body: Payload };
type Reply = { id?: string; status?: string };

const attribute = (attributes: Attribute[], key: string) =>
  attributes.find((item) => item.key === key)?.value.stringValue;
const unique = (values: (string | undefined)[]) =>
  [...new Set(values.filter((value): value is string => value !== undefined))].sort();

// Both listeners bind only to loopback. No model or external collector is needed.
export async function main() {
  await mkdir(".omega", { recursive: true });
  const root = await mkdtemp(join(process.cwd(), ".omega", "docs-export-telemetry-"));
  const received: Delivery[] = [];
  const collectorToken = "docs-only-collector-token-not-a-secret";
  let server: AgentServerHandle | undefined;
  let receiver: ReturnType<typeof createServer> | undefined;
  try {
    await writeFile(join(root, "omega.studio.json"), JSON.stringify({ entries: [{
      id: "telemetry", kind: "workflow", module: "./workflows.mjs", export: "telemetry"
    }] }));
    await writeFile(join(root, "workflows.mjs"), `
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@omega/core";
const echo = tool({ name: "telemetry_echo", description: "Return a local acknowledgement.",
  inputSchema: {}, execute: () => "telemetry complete" });
export const telemetry = defineWorkflow({ id: "telemetry", name: "Telemetry example",
  steps: [inputStep("input"), toolStep("work", echo, { arguments: {} }), outputStep("final")] });
// No explicit trace sink: the worker's environment configures the default OTLP exporter.
export const app = createOmega();
`);

    receiver = createServer({ maxHeaderSize: 8192 }, (req, res) => {
      if (req.method !== "POST" || !["/v1/traces", "/v1/metrics"].includes(req.url ?? "")) {
        res.writeHead(404).end(); req.resume(); return;
      }
      if (received.length >= 128) { res.writeHead(503).end(); req.resume(); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      req.setTimeout(5_000, () => req.destroy());
      req.on("error", () => res.destroy());
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 256 * 1024) { res.writeHead(413).end(); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Payload;
          if (body === null || typeof body !== "object") { res.writeHead(400).end(); return; }
          received.push({ path: req.url!, contentType: req.headers["content-type"] ?? "",
            headersValid: req.headers.authorization === `Bearer ${collectorToken}`, body });
          res.writeHead(200, { "content-type": "application/json" }).end("{}");
        } catch { res.writeHead(400).end(); }
      });
    });
    receiver.maxConnections = 8;
    receiver.maxHeadersCount = 32;
    await new Promise<void>((resolve, reject) => {
      receiver!.once("error", reject);
      receiver!.listen(0, "127.0.0.1", resolve);
    });
    const endpoint = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
    const token = randomBytes(32).toString("hex");
    // A complete env, not a merge with the caller's collector settings or provider credentials.
    server = await startAgentServer({
      projectPath: root, storePath: join(root, "runs.sqlite"),
      host: "127.0.0.1", port: 0, token, graceMs: 0, runEventsFlushMs: 0,
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
        OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer%20${collectorToken}`,
        OTEL_EXPORTER_OTLP_TIMEOUT: "1000",
        OTEL_SERVICE_NAME: "docs-otel-agent",
        OTEL_METRICS_EXPORTER: "otlp",
        OTEL_METRIC_EXPORT_INTERVAL: "200",
        OMEGA_OTEL_FLUSH_MS: "200",
        OMEGA_INSTANCE_ID: "docs-otel-instance"
      }
    });
    // Without Prefer: respond-async, the served API waits for the workflow to finish.
    const response = await fetch(server.url + "/studio/v1/runs", {
      method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ entry: "telemetry", input: "go" })
    });
    const run = await response.json() as Reply;
    if (response.status !== 200 || run.status !== "succeeded" || !run.id) {
      throw new Error("telemetry workflow did not succeed");
    }
    const runId = run.id;
    const tracePosts = () => received.filter((row) => row.path === "/v1/traces");
    const metricPosts = () => received.filter((row) => row.path === "/v1/metrics");
    const spans = () => tracePosts().flatMap((row) => (row.body.resourceSpans ?? [])
      .flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans)));
    const completedTools = () => spans().filter((span) =>
      span.name === "execute_tool telemetry_echo" && span.status.code === 1
      && attribute(span.attributes, "omega.run.id") === runId);
    const readings = () => metricPosts().flatMap((row) => (row.body.resourceMetrics ?? [])
      .flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics)));
    const successes = () => readings().filter((metric) =>
      metric.name === "omega_http_responses_success_total");
    const successfulResponses = () => Math.max(0, ...successes().flatMap((metric) =>
      metric.sum?.dataPoints.map((point) => point.asDouble) ?? []));

    // Workflow completion is not a run.finished terminal event in the default exporter.
    // Wait for its idle flush while the worker and receiver are still alive. Closing the
    // front process's trace sink would not flush this separate worker's queue.
    const deadline = Date.now() + 10_000;
    while (completedTools().length === 0 || successfulResponses() < 1) {
      if (Date.now() >= deadline) throw new Error("OTLP exports did not arrive in time");
      await sleep(25);
    }
    const beforeClose = metricPosts().length;
    await server.close(); // Stops periodic metrics sends and awaits one final bounded POST.
    server = undefined;

    // Derive only non-secret facts from received wire bodies, never print headers or raw payloads.
    const traces = tracePosts(), metrics = metricPosts();
    const traceResources = traces.flatMap((row) => row.body.resourceSpans ?? []);
    const metricResources = metrics.flatMap((row) => row.body.resourceMetrics ?? []);
    return {
      runId, status: run.status,
      traces: {
        path: traces[0]?.path ?? null, exports: traces.length,
        allJson: traces.every((row) => row.contentType === "application/json"),
        headersValid: traces.every((row) => row.headersValid),
        serviceNames: unique(traceResources.map((row) => attribute(row.resource.attributes, "service.name"))),
        spanNames: unique(spans().map((span) => span.name)),
        runIds: unique(spans().map((span) => attribute(span.attributes, "omega.run.id"))),
        completedToolSpans: completedTools().length,
        modelSpans: spans().filter((span) => attribute(span.attributes, "gen_ai.operation.name") === "chat").length
      },
      metrics: {
        path: metrics[0]?.path ?? null, exports: metrics.length,
        allJson: metrics.every((row) => row.contentType === "application/json"),
        headersValid: metrics.every((row) => row.headersValid),
        shutdownExport: metrics.length > beforeClose,
        serviceNames: unique(metricResources.map((row) => attribute(row.resource.attributes, "service.name"))),
        instanceIds: unique(metricResources.map((row) => attribute(row.resource.attributes, "service.instance.id"))),
        names: unique(readings().map((metric) => metric.name)),
        successfulResponses: successfulResponses(),
        cumulative: successes().length > 0 && successes().every((metric) =>
          metric.sum?.isMonotonic === true && metric.sum.aggregationTemporality === 2)
      }
    };
  } finally {
    try { await server?.close(); }
    finally {
      try {
        if (receiver) {
          receiver.closeAllConnections();
          await new Promise<void>((resolve) => receiver!.close(() => resolve()));
        }
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  }
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
