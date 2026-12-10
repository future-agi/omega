import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const example = new URL("./export-traces-and-metrics.ts", import.meta.url);
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const preload = new URL("../../_shared/preload.ts", import.meta.url).href;

test("served tool-only run exports correlated OTLP traces and cumulative runtime metrics without credentials", {
  timeout: 55_000
}, async () => {
  assert.ok(existsSync(example), "the runnable traces and metrics example must exist");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child prints JSON, not a nested test report.
  delete env.OMEGA_TEST_ALLOW_HOSTS;
  delete env.OMEGA_TEST_LIVEKIT_URL;
  // Do not inherit an operator's telemetry destinations or credentials into this keyless check.
  for (const name of Object.keys(env)) {
    if (name.startsWith("OTEL_") || name.startsWith("FI_") || name.startsWith("OMEGA_OTEL_")
      || name.startsWith("OMEGA_TRACE_") || name.startsWith("OMEGA_RUN_EVENTS_")) delete env[name];
  }
  const source = `
    import { withReplay } from "@omega/core/testing";
    const { main } = await import(${JSON.stringify(example.href)});
    const { result, requests } = await withReplay({ exchanges: [] }, () => main());
    if (requests.length !== 0) throw new Error("telemetry example must not call a model");
    process.stdout.write(JSON.stringify({ ...result, modelRequests: requests.length }) + "\\n");
  `;
  let output: { stdout: string; stderr: string };
  try {
    output = await exec(process.execPath, ["--import", "tsx", "--import", preload,
      "--input-type=module", "-e", source], {
      cwd: repo, env, timeout: 45_000, killSignal: "SIGKILL", maxBuffer: 256 * 1024
    });
  } catch {
    // Never echo a failed child's potentially credential-bearing output.
    throw new Error("telemetry example child did not complete");
  }
  const text = output.stdout + output.stderr;
  assert.ok(!text.includes("docs-only-collector-token-not-a-secret"),
    "the dummy collector credential must not appear in child output");
  assert.ok(!/\b[0-9a-f]{64}\b/i.test(text), "the random server token must not appear in output");
  assert.ok(!/authorization|Bearer(?:\s|%20)|OTEL_EXPORTER_OTLP_HEADERS/i.test(text),
    "raw authentication headers must not appear in output");
  const lines = output.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "the child prints exactly one non-secret JSON line");
  const result = JSON.parse(lines[0]!);
  assert.equal(result.status, "succeeded");
  assert.equal(typeof result.runId, "string");
  assert.ok(result.runId.length > 0);
  assert.equal(result.modelRequests, 0);

  const traces = result.traces;
  assert.equal(traces.path, "/v1/traces");
  assert.ok(traces.exports >= 1, "a trace POST must actually reach the receiver");
  assert.equal(traces.allJson, true);
  assert.equal(traces.headersValid, true);
  assert.deepEqual(traces.serviceNames, ["docs-otel-agent"]);
  assert.ok(traces.spanNames.includes("execute_tool telemetry_echo"));
  assert.ok(traces.runIds.includes(result.runId), "wire omega.run.id must match the served run");
  assert.ok(traces.completedToolSpans >= 1, "the matching tool span must be complete, not just queued");
  assert.equal(traces.modelSpans, 0, "the worker must export no chat/model spans");

  const metrics = result.metrics;
  assert.equal(metrics.path, "/v1/metrics");
  assert.ok(metrics.exports >= 1, "a metrics POST must actually reach the receiver");
  assert.equal(metrics.allJson, true);
  assert.equal(metrics.headersValid, true);
  assert.equal(metrics.shutdownExport, true, "server close must deliver a final metrics snapshot");
  assert.deepEqual(metrics.serviceNames, ["docs-otel-agent"]);
  assert.deepEqual(metrics.instanceIds, ["docs-otel-instance"]);
  for (const name of ["omega_http_responses_success_total", "omega_http_response_duration_seconds",
    "omega_process_cpu_user_seconds_total", "omega_process_resident_memory_bytes", "omega_worker_up"]) {
    assert.ok(metrics.names.includes(name), `missing runtime reading: ${name}`);
  }
  assert.ok(metrics.successfulResponses >= 1, "the successful served request must be counted");
  assert.equal(metrics.cumulative, true, "HTTP success is a monotonic cumulative OTLP sum");
  assert.ok(!metrics.names.includes("omega_instance_info"), "instance identity is a resource attribute");
});
