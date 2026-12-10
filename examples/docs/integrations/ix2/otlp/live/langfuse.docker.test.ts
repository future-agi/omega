// Live: the Langfuse page's example, langfuse.ts, sends its run to a real self-hosted Langfuse with
// the two variables langfuse.env.sh sets, and the test reads the run back through Langfuse's public
// API. The model replies are recorded; Langfuse is real (langfuse-compose.yaml, Langfuse 4.53.0).
//
//   docker compose -p omega-langfuse -f examples/docs/integrations/ix2/otlp/live/langfuse-compose.yaml up -d --wait
//   OMEGA_TEST_LANGFUSE_REQUIRED=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test examples/docs/integrations/ix2/otlp/live/langfuse.docker.test.ts
//   docker compose -p omega-langfuse -f examples/docs/integrations/ix2/otlp/live/langfuse-compose.yaml down -v
//
// `--wait` returns once the web app and the worker pass their health checks, after Langfuse's
// migrations: about two minutes on the first start. OMEGA_TEST_LANGFUSE_URL
// overrides http://127.0.0.1:62300. Without Langfuse the live test is skipped (and fails with
// OMEGA_TEST_LANGFUSE_REQUIRED=1); the compose test needs no service.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED, langfuseHeaders, withOtelEnv } from "../langfuse-output.ts";
import { main } from "../langfuse.ts";
import { liveGate, matchCaptured, poll, spanTree, type LiveSpan } from "./live-backends.ts";

const LANGFUSE = process.env.OMEGA_TEST_LANGFUSE_URL ?? "http://127.0.0.1:62300";
const KEYS = { publicKey: "pk-lf-omega-live", secretKey: "sk-lf-omega-live" };
const COMPOSE = readFileSync(new URL("./langfuse-compose.yaml", import.meta.url), "utf8");
const skip = await liveGate("Langfuse", `${LANGFUSE}/api/public/health`, "OMEGA_TEST_LANGFUSE_REQUIRED");

test("the compose file creates the key pair the test sends, and pins every image", () => {
  assert.match(COMPOSE, new RegExp(`LANGFUSE_INIT_PROJECT_PUBLIC_KEY: ${KEYS.publicKey}\\n`));
  assert.match(COMPOSE, new RegExp(`LANGFUSE_INIT_PROJECT_SECRET_KEY: ${KEYS.secretKey}\\n`));
  const images = [...COMPOSE.matchAll(/image: (\S+)/g)].map((match) => match[1]!);
  assert.equal(images.length, 6);
  for (const image of images) assert.match(image, /:[\w.-]*\d[\w.-]*$/, `${image} has a version tag`);
});

interface Observation {
  id: string;
  traceId: string;
  parentObservationId: string | null;
  type: string;
  name: string;
  startTime: string;
  endTime: string;
  model: string;
  usageDetails: Record<string, number>;
  metadata: Record<string, unknown>;
}

/** Langfuse's observations of the run `runId`, once all six are stored. */
async function observations(runId: string): Promise<Observation[] | undefined> {
  const authorization = `Basic ${Buffer.from(`${KEYS.publicKey}:${KEYS.secretKey}`).toString("base64")}`;
  const url = `${LANGFUSE}/api/public/v2/observations?limit=100&fields=core,basic,usage,model,metadata`;
  const response = await fetch(url, { headers: { authorization } });
  assert.equal(response.status, 200, await response.clone().text());
  const { data } = (await response.json()) as { data: Observation[] };
  const found = data.filter((observation) => observation.metadata["attributes.omega.run.id"] === runId);
  return found.length >= 6 ? found : undefined;
}

function toLiveSpan(observation: Observation): LiveSpan {
  const usage = observation.usageDetails;
  return {
    name: observation.name,
    spanId: observation.id,
    parentId: observation.parentObservationId ?? undefined,
    traceId: observation.traceId,
    start: Date.parse(observation.startTime),
    end: Date.parse(observation.endTime),
    details: [
      `type=${observation.type}`,
      ...(observation.model === "" ? [] : [`model=${observation.model}`]),
      ...(usage.total === undefined ? [] : [`usage=${usage.input} in, ${usage.output} out`])
    ]
  };
}

test("self-hosted Langfuse stores the run: a generation per model call, with model and usage", { skip }, async (t) => {
  t.mock.method(console, "log", () => {});
  const env = {
    OTEL_EXPORTER_OTLP_ENDPOINT: `${LANGFUSE}/api/public/otel`,
    OTEL_EXPORTER_OTLP_HEADERS: langfuseHeaders(KEYS.publicKey, KEYS.secretKey)
  };
  const { result } = await withOtelEnv(env, () => withReplay({ exchanges: RECORDED }, () => main()));
  assert.equal(result.content, "Order A-1042 has shipped.");

  // The worker writes the spans to ClickHouse a few seconds after Langfuse accepts them.
  const found = await poll(() => observations(result.id), 90_000, 2000);
  const generations = found.filter((observation) => observation.type === "GENERATION");
  assert.equal(generations.length, 2);
  for (const generation of generations) assert.deepEqual(generation.usageDetails, { input: 50, output: 10, total: 60 });

  const lines = [
    "langfuse: GET /api/public/v2/observations found the run",
    `service: ${String(found[0]!.metadata["resourceAttributes.service.name"])}`,
    ...spanTree(found.map(toLiveSpan))
  ];
  matchCaptured(new URL("./captured/langfuse.txt", import.meta.url), lines);
});
