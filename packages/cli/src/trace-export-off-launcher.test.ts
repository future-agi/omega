import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "@omega/core";
import { main } from "./cli-main.js";

const variables = ["OMEGA_TRACE_EXPORT_MODE", "FI_API_KEY", "FI_SECRET_KEY", "FI_BASE_URL", "FI_TRACES_URL", "FI_PROJECT_NAME", "OMEGA_FI_TRACING", "OMEGA_FI_CAPTURE_CONTENT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT", "OMEGA_TRACE_FILE"] as const;
let root: string;
let previousCwd: string;
let previousExit: typeof process.exitCode;
let server: Server | undefined;
let requests: string[];
let output: string[];

beforeEach(async () => {
  previousCwd = process.cwd(); previousExit = process.exitCode;
  root = await mkdtemp(path.join(tmpdir(), "omega-trace-off-launcher-"));
  process.chdir(root); process.exitCode = 0;
  for (const name of variables) vi.stubEnv(name, undefined);
  vi.stubEnv("HOME", root); vi.stubEnv("OMEGA_HOME", path.join(root, ".omega"));
  requests = []; output = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await writeFile(path.join(root, "omega.agent.json"), JSON.stringify({ id: "synthetic-cli", name: "Synthetic CLI", model: "echo", instructions: "Answer once.", tools: [], skills: [], handoffs: [], memory: { enabled: false } }));
});
afterEach(async () => {
  try { await core.closeDefaultTraceEgress(); }
  finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      server = undefined;
    }
    process.chdir(previousCwd); process.exitCode = previousExit;
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
async function collector(): Promise<string> {
  server = createServer((request, response) => {
    request.resume(); request.on("end", () => {
      requests.push(request.url ?? ""); response.writeHead(200, { "content-type": "application/json" }); response.end("{}");
    });
  });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function run(): Promise<void> {
  await main(["run", "--spec", path.join(root, "omega.agent.json"), "--input", "synthetic-input", "--no-learned-skills", "--no-route-policy", "--json"]);
}

describe("shipped CLI run trace export OFF seam", () => {
  it.each(["off", undefined] as const)("real in-process omega run with mode %s preserves completion and changes only FI export", async mode => {
    const baseUrl = await collector();
    const apiKey = `synthetic-api-${randomUUID()}`, secretKey = `synthetic-secret-${randomUUID()}`;
    vi.stubEnv("FI_API_KEY", apiKey); vi.stubEnv("FI_SECRET_KEY", secretKey); vi.stubEnv("FI_BASE_URL", baseUrl);
    vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", mode);
    await run(); await core.closeDefaultTraceEgress();
    expect(process.exitCode).toBe(0); expect(output.join("")).toContain("synthetic-input");
    expect(process.env.FI_API_KEY === apiKey).toBe(true); expect(process.env.FI_SECRET_KEY === secretKey).toBe(true);
    if (mode === "off") {
      expect(requests).toEqual([]); expect(core.resolveFutureAgiTracingConfig() === undefined).toBe(true);
    } else {
      expect(requests).toEqual(["/tracer/v1/traces"]); expect(core.resolveFutureAgiTracingConfig() !== undefined).toBe(true);
    }
  });
  for (const variable of ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT", "OMEGA_TRACE_FILE"] as const) {
    it.each(["blank", "supplied"])(`refuses ${variable} (%s) without a run or trace file`, async form => {
      const baseUrl = await collector();
      const file = path.join(root, "must-not-exist.json");
      vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", "off");
      vi.stubEnv(variable, form === "blank" ? "" : variable === "OMEGA_TRACE_FILE" ? file : `${baseUrl}/synthetic?token=${randomUUID()}`);
      await expect(run()).rejects.toMatchObject({ code: "invalid_trace_export_policy", variable, message: `invalid_trace_export_policy: ${variable} is set while OMEGA_TRACE_EXPORT_MODE=off; unset it to run with automatic trace export off.` });
      expect(output).toEqual([]); expect(requests).toEqual([]);
      await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    });
  }
  it("unset mode file positive control writes real run events", async () => {
    const file = path.join(root, "positive-trace.json"); vi.stubEnv("OMEGA_TRACE_FILE", file);
    await run(); await core.closeDefaultTraceEgress();
    expect(process.exitCode).toBe(0); expect(await readFile(file, "utf8")).toContain("run.finished");
  });
  it("malformed mode refuses the real run with a names-only error", async () => {
    vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", `synthetic-invalid-${randomUUID()}`);
    await expect(run()).rejects.toMatchObject({ code: "invalid_trace_export_policy", variable: "OMEGA_TRACE_EXPORT_MODE", message: "invalid_trace_export_policy: OMEGA_TRACE_EXPORT_MODE must be unset or exactly off (lowercase, no surrounding whitespace)." });
    expect(output).toEqual([]);
  });
});
