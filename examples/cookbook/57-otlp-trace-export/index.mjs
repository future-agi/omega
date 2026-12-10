/**
 * Cookbook 57: ship an agent's traces to any OpenTelemetry collector over OTLP/HTTP.
 *
 * A local collector (a small node:http server) stands in for Jaeger, Langfuse or an OpenTelemetry
 * Collector. The recipe runs one tool-calling agent through the SDK with an OTLP egress
 * sink built from the standard OTEL_* variables, then runs `omega run` with the same variables and no
 * code at all, then points the SDK run at a collector that answers 500 to show the run is unaffected.
 *
 * Keyless by default: a scripted model plays the LLM and the CLI uses its echo model. With
 * OMEGA_LIVE_VERTEX=1 (and OMEGA_VERTEX_CREDS) the SDK agent runs on Gemini through Vertex AI, capped at
 * three model calls; the collector stays local.
 *
 *     node examples/cookbook/57-otlp-trace-export/index.mjs
 */
import { spawn } from "node:child_process";
import { cpSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CompositeTraceSink, InMemoryTraceSink, resolveOtelEgressFromEnv, runAgent, tool } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { lastToolOutputs, liveOrScripted, scriptedModel } from "@omega/core/testing";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");

// 1. A local OTLP/HTTP collector. It records every POST (path, headers, raw body) and answers
//    `status`. Real collectors listen on :4318 and take POST /v1/traces with this JSON body.
export async function startCollector({ status = 200 } = {}) {
  const posts = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      posts.push({ path: request.url, headers: request.headers, body });
      response.writeHead(status, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: `http://127.0.0.1:${server.address().port}`,
    posts,
    /** Every span in every POST, in arrival order. */
    spans: () => posts.flatMap((post) => JSON.parse(post.body).resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((scope) => scope.spans))),
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

// 2. The agent: one tool. The question carries an email address, to show what never leaves the process.
export const QUESTION = "Where is order A-1001? You can reach me at jane@example.com.";

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Shipping status of an order.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }) => ({ orderId, status: "shipped", eta: "2026-09-26" })
});

const usage = { inputTokens: 120, outputTokens: 18, totalTokens: 138 };
const SCRIPT = {
  id: "scripted-orders",
  turns: [
    { content: "", toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "A-1001" } }], usage },
    (request) => {
      const [order] = lastToolOutputs(request);
      return { content: `Order ${order.output.orderId} has ${order.output.status}; it should arrive on ${order.output.eta}.`, usage };
    }
  ]
};

/** The scripted model (it reports token usage), or Gemini on Vertex AI with OMEGA_LIVE_VERTEX=1. */
export const createModel = () => liveOrScripted({ scripted: SCRIPT, maxCalls: 3 });
/** Always the scripted model: the outage demo uses it, so a live run makes at most three model calls. */
export const createScriptedModel = () => scriptedModel(SCRIPT);

// 3. The trace sink. resolveOtelEgressFromEnv reads the standard variables and returns undefined when
//    no endpoint is set. The egress sink is write-only, so it is composed with an in-memory sink that
//    can list: evals and simulations read a run's trace back through list(). With no `trace` option,
//    OmegaRuntime builds this same composite from process.env by itself.
export function otlpTraceSink(env) {
  const egress = resolveOtelEgressFromEnv(env);
  if (egress === undefined) throw new Error("Set OTEL_EXPORTER_OTLP_ENDPOINT to export traces.");
  return { egress, sink: new CompositeTraceSink([new InMemoryTraceSink(), egress]) };
}

// 4. One traced run. flush() delivers whatever is still queued and close() drops the exit hook; a
//    finished run is already on its way, because egress posts a trace as soon as the run ends.
//    maxTurns: 1 allows one tool turn and then an answer (plus one retry of it): three calls at most.
export async function runTracedAgent({ endpoint, model = createModel(), serviceName = "order-desk" }) {
  const { egress, sink } = otlpTraceSink({
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer demo-token",
    OTEL_SERVICE_NAME: serviceName
  });
  const result = await runAgent(
    {
      id: "order-desk",
      name: "Order desk",
      instructions: "Answer questions about an order. Call lookup_order first, then reply in one sentence.",
      model: model.id,
      tools: [lookupOrder]
    },
    QUESTION,
    { providers: [model], trace: sink, maxTurns: 1 }
  );
  await egress.flush();
  egress.close();
  return { result, stats: egress.stats(), localEvents: await sink.list(result.traceId) };
}

// 5. No code: the CLI reads the same variables. `omega run` posts the trace before the process exits.
//    It runs in a temporary copy of the project, with its own HOME.
let home;
export async function runCliWithOtel({ endpoint, input = QUESTION }) {
  home ??= tempDir("omega-cookbook-57-home-");
  const project = tempDir("omega-cookbook-57-project-");
  cpSync(join(HERE, "omega.agent.json"), join(project, "omega.agent.json"));
  const env = {
    ...process.env,
    HOME: home,
    OMEGA_NO_UPDATE_CHECK: "1",
    OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer demo-token",
    OTEL_SERVICE_NAME: "order-desk-cli"
  };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete env[name];
  delete env.OMEGA_TRACE_FILE;
  const child = spawn(process.execPath, [OMEGA_BIN, "run", "--spec", "omega.agent.json", "--input", input], { cwd: project, env });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const exit = await new Promise((resolve) => child.on("close", resolve));
  return { exit, stdout, stderr };
}

/** A span attribute's value as a plain JS value. */
export function attribute(span, key) {
  const found = span.attributes.find((item) => item.key === key);
  return found === undefined ? undefined : Object.values(found.value)[0];
}

function resourceAttribute(post, key) {
  const found = JSON.parse(post.body).resourceSpans[0].resource.attributes.find((item) => item.key === key);
  return found?.value.stringValue;
}

function describe(collector) {
  const post = collector.posts[0];
  const spans = collector.spans();
  console.log(`  POST ${post.path}  authorization: ${post.headers.authorization}  service.name: ${resourceAttribute(post, "service.name")}`);
  console.log(`  spans: ${spans.map((span) => span.name).join(", ")}`);
  console.log(`  question, email or order id on the wire: ${collector.posts.some((item) => /A-1001|jane@example\.com/.test(item.body)) ? "yes" : "no"}`);
}

if (isMain(import.meta.url)) {
  const collector = await startCollector();
  const traced = await runTracedAgent({ endpoint: collector.endpoint });
  console.log("answer:", traced.result.content);
  console.log("SDK run -> collector:");
  describe(collector);
  console.log(`  usage reported by the model: ${traced.result.usage?.totalTokens ?? "none"} tokens; gen_ai.usage.* on the wire: ${collector.spans().some((span) => span.attributes.some((item) => item.key.startsWith("gen_ai.usage."))) ? "yes" : "no"}`);
  console.log(`  egress stats: exported ${traced.stats.exported}, attributes withheld ${traced.stats.attributesDropped}, failed posts ${traced.stats.failedPosts}`);
  await collector.close();

  const cliCollector = await startCollector();
  const cli = await runCliWithOtel({ endpoint: cliCollector.endpoint, input: "Where is order A-1001?" });
  console.log(`\nomega run (exit ${cli.exit}): ${cli.stdout.trim()}`);
  describe(cliCollector);
  await cliCollector.close();

  const down = await startCollector({ status: 500 });
  const unaffected = await runTracedAgent({ endpoint: down.endpoint, model: createScriptedModel() });
  console.log(`\ncollector answering 500: the run still answered (${unaffected.result.content.length > 0 ? "yes" : "no"}); posts tried ${down.posts.length}, spans dropped ${unaffected.stats.dropped.post_failed}, exported ${unaffected.stats.exported}`);
  await down.close();
}
