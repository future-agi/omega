// The Langfuse contract: with the two variables langfuse.env.sh sets, a plain runAgent call is one
// OTLP/HTTP JSON POST to <endpoint>/v1/traces, under /api/public/otel, with HTTP Basic credentials made
// of the public and secret keys, the ingestion-version header and GenAI span attributes. Langfuse is a
// stand-in on 127.0.0.1; the model is recorded OpenAI responses.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseOtlpHeaders, resolveTracesUrl } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { startStandIn } from "../stand-in.ts";
import { main } from "./langfuse.ts";
import { KEYS, RECORDED, attributeList, langfuseEnv, langfuseHeaders, main as output, withOtelEnv } from "./langfuse-output.ts";

const ENV_FILE = fileURLToPath(new URL("./langfuse.env.sh", import.meta.url));

/** Source langfuse.env.sh in bash with the placeholder keys and return the OTEL_* it exports. */
function sourceEnvFile(): Record<string, string> {
  const run = spawnSync("bash", ["-c", `source "${ENV_FILE}" && env | grep '^OTEL_' | sort`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...KEYS }
  });
  assert.equal(run.status, 0, run.stderr);
  return Object.fromEntries(run.stdout.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
}

test("langfuse.env.sh sets the endpoint and the Basic credentials from the two keys", () => {
  const vars = sourceEnvFile();
  assert.deepEqual(Object.keys(vars), ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"]);
  assert.equal(vars.OTEL_EXPORTER_OTLP_ENDPOINT, "https://cloud.langfuse.com/api/public/otel");
  assert.equal(vars.OTEL_EXPORTER_OTLP_HEADERS, langfuseHeaders(KEYS.LANGFUSE_PUBLIC_KEY, KEYS.LANGFUSE_SECRET_KEY));
  const headers = parseOtlpHeaders(vars.OTEL_EXPORTER_OTLP_HEADERS);
  assert.equal(headers.Authorization, "Basic cGstbGYtcHVibGljOnNrLWxmLXNlY3JldA==", "%20 decodes to a space; the == padding is kept");
  assert.equal(headers["x-langfuse-ingestion-version"], "4");
});

test("a plain runAgent call reaches Langfuse's OpenTelemetry endpoint", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, langfuse, spans, decoded } = await output();
  assert.equal(result.content, "Order A-1042 has shipped.");
  assert.equal(langfuse.requests.length, 1);
  const [post] = langfuse.requests;
  assert.equal(post!.method, "POST");
  assert.equal(post!.path, "/api/public/otel/v1/traces");
  assert.equal(post!.headers["content-type"], "application/json");
  assert.equal(decoded, `${KEYS.LANGFUSE_PUBLIC_KEY}:${KEYS.LANGFUSE_SECRET_KEY}`);
  assert.equal(post!.headers["x-langfuse-ingestion-version"], "4");
  assert.equal(post!.raw.includes(KEYS.LANGFUSE_SECRET_KEY), false, "the keys travel only in the header");

  const chats = spans.filter((span) => span.name === "chat gpt-4o-mini");
  assert.equal(chats.length, 2);
  for (const chat of chats) {
    const attributes = attributeList(chat, "gen_ai.");
    for (const pair of ["gen_ai.operation.name=chat", "gen_ai.provider.name=openai", "gen_ai.response.model=gpt-4o-mini"]) {
      assert.ok(attributes.includes(pair), `${pair} in ${attributes.join(", ")}`);
    }
    assert.ok(attributes.includes("gen_ai.usage.input_tokens=50") && attributes.includes("gen_ai.usage.output_tokens=10"));
  }
  const toolSpan = spans.find((span) => span.name === "execute_tool lookup_order")!;
  assert.ok(attributeList(toolSpan).includes("gen_ai.tool.name=lookup_order"));
  assert.equal(post!.raw.includes("Where is order"), false, "no prompt leaves the process");
  assert.equal(post!.raw.includes("has shipped"), false, "no answer leaves the process");
  assert.equal(log.mock.calls[0]!.arguments[0], "answer: Order A-1042 has shipped.");
});

test("Langfuse's own spelling, a literal space after Basic, sends the same header", async (t) => {
  t.mock.method(console, "log", () => {});
  const langfuse = await startStandIn();
  try {
    await withOtelEnv(langfuseEnv(langfuse, " "), () => withReplay({ exchanges: RECORDED }, () => main()));
    assert.equal(langfuse.requests[0]!.headers.authorization, "Basic cGstbGYtcHVibGljOnNrLWxmLXNlY3JldA==");
  } finally {
    await langfuse.close();
  }
});

test("OTEL_EXPORTER_OTLP_TRACES_HEADERS is not read: credentials there never reach Langfuse", async (t) => {
  t.mock.method(console, "log", () => {});
  const langfuse = await startStandIn(() => ({ status: 401, body: {} }));
  try {
    const { OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS } = langfuseEnv(langfuse);
    await withOtelEnv({ OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_TRACES_HEADERS: OTEL_EXPORTER_OTLP_HEADERS }, () =>
      withReplay({ exchanges: RECORDED }, () => main())
    );
    assert.ok(langfuse.requests.length >= 1);
    assert.ok(langfuse.requests.every((request) => request.headers.authorization === undefined));
  } finally {
    await langfuse.close();
  }
});

test("each Langfuse base URL becomes its traces URL; the full traces URL is used as given", async (t) => {
  for (const base of [
    "https://cloud.langfuse.com/api/public/otel",
    "https://us.cloud.langfuse.com/api/public/otel",
    "http://localhost:3000/api/public/otel/"
  ]) {
    assert.equal(resolveTracesUrl(base), `${base.replace(/\/$/, "")}/v1/traces`);
  }
  t.mock.method(console, "log", () => {});
  const langfuse = await startStandIn();
  try {
    const { OTEL_EXPORTER_OTLP_HEADERS } = langfuseEnv(langfuse);
    const OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `${langfuse.url}/api/public/otel/v1/traces`;
    await withOtelEnv({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS }, () =>
      withReplay({ exchanges: RECORDED }, () => main())
    );
    assert.deepEqual(langfuse.requests.map((request) => request.path), ["/api/public/otel/v1/traces"]);
  } finally {
    await langfuse.close();
  }
});

test("the output script prints the answer and what Langfuse received", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(
    log.mock.calls.map((call) => String(call.arguments[0])),
    [
      "answer: Order A-1042 has shipped.",
      "langfuse: 1 POST /api/public/otel/v1/traces",
      "content-type: application/json",
      "authorization: Basic cGstbGYtcHVibGljOnNrLWxmLXNlY3JldA== (decodes to pk-lf-public:sk-lf-secret)",
      "x-langfuse-ingestion-version: 4",
      "spans: invoke_agent order-desk, agent.contract.evaluated, run.checkpointed, chat gpt-4o-mini, " +
        "execute_tool lookup_order, chat gpt-4o-mini",
      "chat gpt-4o-mini model: gen_ai.provider.name=openai, gen_ai.request.model=gpt-4o-mini, " +
        "gen_ai.response.model=gpt-4o-mini, gen_ai.response.id=resp_01, gen_ai.response.finish_reasons=completed",
      "chat gpt-4o-mini tokens: gen_ai.usage.input_tokens=50, gen_ai.usage.output_tokens=10, gen_ai.usage.total_tokens=60",
      "the question on the wire: no"
    ]
  );
});
