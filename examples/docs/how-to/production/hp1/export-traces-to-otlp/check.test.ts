// Tests "Export traces to OTLP": what reaches a stand-in collector from the SDK (the page's output
// block), the environment step 1 sets, the shutdown flush, the CLI and own-sink variations, and the
// limits the page states. The model is recorded OpenAI responses; the collector is on 127.0.0.1.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";
import { InMemoryTraceSink, agent, closeDefaultTraceEgress, createOmega, createProviderFromModel } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { startCollector } from "../support/local-servers.ts";
import { scratchProject } from "../support/omega-cli.ts";
import { QUESTION, describePosts, fixture, main, useCollector } from "./check.ts";
import { main as runOrderDesk, orderDesk, runWithMySink, shutdown } from "./export-traces.ts";

const ENV_FILE = fileURLToPath(new URL("./otel.env.sh", import.meta.url));
const PROJECT = fileURLToPath(new URL("./project", import.meta.url));
const OTEL_KEYS = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_SERVICE_NAME", "OTEL_TRACES_SAMPLER_ARG"];

afterEach(async () => {
  await closeDefaultTraceEgress();
  for (const key of OTEL_KEYS) delete process.env[key];
});

test("check that it works: one POST with the header and service name, and six spans", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, posts, lines } = await main();
  assert.equal(result.content, "Order A-1042 has shipped.");
  assert.equal(posts.length, 1);
  assert.deepEqual(lines, [
    "POST /v1/traces  authorization: Bearer test-token  service.name: order-desk",
    "spans: invoke_agent order-desk, agent.contract.evaluated, run.checkpointed, chat gpt-4o-mini, " +
      "execute_tool lookup_order, chat gpt-4o-mini",
    "the question on the wire: no"
  ]);
  const [root, ...children] = posts[0]!.spans;
  assert.ok(children.every((span) => span.traceId === root!.traceId && span.parentSpanId !== undefined));
  assert.ok(!posts[0]!.raw.includes("A-1042"), "the order id the model passed to the tool stays local");
  assert.ok(!posts[0]!.raw.includes("shipped"), "the tool's result and the answer stay local");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["answer: Order A-1042 has shipped.", ...lines]);
});

test("step 1: the variables file sets the endpoint, the header from a secret, and the service name", async () => {
  const project = scratchProject(null, "omega-otel-env-");
  try {
    project.write("print.sh", `source "${ENV_FILE}"\nenv | grep '^OTEL_' | sort\n`);
    const run = await project.bash(`${project.dir}/print.sh`, [], { COLLECTOR_TOKEN: "t0ken" });
    assert.equal(run.exit, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split("\n"), [
      "OTEL_EXPORTER_OTLP_ENDPOINT=https://otel-collector.example.com:4318",
      "OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer t0ken",
      "OTEL_SERVICE_NAME=order-desk"
    ]);
  } finally {
    project.remove();
  }
});

test("step 3: shutdown() delivers what is queued and resets the exporter", async (t) => {
  t.mock.method(console, "log", () => {});
  const collector = await startCollector();
  try {
    useCollector(collector.url);
    await withReplay(fixture, () => runOrderDesk(QUESTION));
    await shutdown();
    assert.equal(collector.posts.length, 1, "the trace has reached the collector once shutdown() resolves");
  } finally {
    await collector.close();
  }
});

test("a runtime built by createOmega with no trace exports the same way", async () => {
  const collector = await startCollector();
  try {
    useCollector(collector.url);
    await withReplay(fixture, async () => {
      const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")], agents: [agent(orderDesk)] });
      return app.run(QUESTION);
    });
    await shutdown();
    assert.equal(collector.posts.length, 1);
    assert.equal(collector.posts[0]?.spans[0]?.name, "invoke_agent order-desk");
  } finally {
    await collector.close();
  }
});

test("variation: omega run exports with the same variables and no code", async () => {
  const collector = await startCollector();
  const project = scratchProject(PROJECT, "omega-otel-cli-");
  try {
    // The command the variation shows, with the variables pointed at the stand-in collector.
    const run = await project.omega(["run", "--spec", "omega.agent.json", "--input", QUESTION], {
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer test-token",
      OTEL_SERVICE_NAME: "order-desk"
    });
    assert.equal(run.exit, 0, run.stderr);
    assert.deepEqual(describePosts(collector.posts, QUESTION), [
      "POST /v1/traces  authorization: Bearer test-token  service.name: order-desk",
      "spans: invoke_agent order-desk, agent.contract.evaluated, run.checkpointed, chat echo",
      "the question on the wire: no"
    ]);
  } finally {
    project.remove();
    await collector.close();
  }
});

test("variation: your own sink keeps every event while the exporter sends the trace", async () => {
  const collector = await startCollector();
  try {
    useCollector(collector.url);
    const mine = new InMemoryTraceSink();
    const { result } = await withReplay(fixture, () => runWithMySink(mine));
    await shutdown();
    const events = await mine.list(result.traceId);
    assert.ok(events.some((event) => event.kind === "tool.finished"));
    assert.equal(collector.posts.length, 1);
    // Without the variables, the tee adds nothing and hands your sink back.
    for (const key of OTEL_KEYS) delete process.env[key];
    const { teeWithDefaultTraceEgress } = await import("@omega/core");
    assert.equal(teeWithDefaultTraceEgress(mine), mine);
  } finally {
    await collector.close();
  }
});

test("limits: a sampling ratio of 0 sends nothing, and model spans carry only the usage the provider reported", async (t) => {
  t.mock.method(console, "log", () => {});
  const collector = await startCollector();
  try {
    useCollector(collector.url, { OTEL_TRACES_SAMPLER_ARG: "0" });
    await withReplay(fixture, () => runOrderDesk(QUESTION));
    await shutdown();
    assert.equal(collector.posts.length, 0);
    for (const key of OTEL_KEYS) delete process.env[key];
    useCollector(collector.url);
    const { result } = await withReplay(fixture, () => runOrderDesk(QUESTION));
    await shutdown();
    assert.ok((result.usage?.totalTokens ?? 0) > 0, "the run reported usage");
    const keys = collector.posts.flatMap((post) => post.spans.flatMap((span) => Object.keys(span.attributes)));
    // The replayed provider reports usage, so the model spans carry it; RunOutput.usage stays the cost source.
    assert.ok(keys.includes("gen_ai.usage.input_tokens"), "a model span carries gen_ai.usage.input_tokens");
    assert.ok(keys.includes("gen_ai.usage.output_tokens"), "a model span carries gen_ai.usage.output_tokens");
    assert.ok(keys.includes("gen_ai.usage.total_tokens"), "a model span carries gen_ai.usage.total_tokens");
  } finally {
    await collector.close();
  }
});
