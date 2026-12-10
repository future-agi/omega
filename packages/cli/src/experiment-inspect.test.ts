import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { experimentCommand } from "./experiment-command.js";
import { main } from "./index.js";
import { ownField } from "./own-fields.js";

const protocol = "studio-experiments/1";
const AT = "2026-12-01T00:00:00.000Z";

const directories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture(routes: Readonly<Record<string, unknown>>) {
  const dir = await mkdtemp(join(tmpdir(), "omega-experiment-inspect-"));
  directories.push(dir);
  const token = randomBytes(32).toString("base64url");
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const url = ownField(req, "url") ?? "";
    seen.push(url);
    const body = Object.hasOwn(routes, url) ? routes[url] : undefined;
    if (body === undefined) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "missing" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = async (...args: string[]) => {
    let stdout = "";
    let stderr = "";
    const code = await experimentCommand([...args, "--server", url, "--token-file", tokenFile], {
      stdout: { write: (chunk: string | Uint8Array) => { stdout += String(chunk); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { stderr += String(chunk); return true; } }
    });
    return { code, stdout, stderr };
  };
  return { url, token, tokenFile, seen, run };
}

describe("omega experiments inspect", () => {
  it("lists regressed examples with input, expected, baseline vs candidate output, score delta, metrics and withinNoise", async () => {
    const comparePayload = {
      protocol,
      baselineId: "base_1",
      candidateId: "cand_1",
      entryId: "triage",
      dataset: "orders",
      baselinePreset: null,
      candidatePreset: { id: "p1", name: "Short", version: 2 },
      status: "regressed",
      verdict: "worse",
      summary: "1 regression",
      improvements: 1,
      regressions: 1,
      criticalRegressions: 0,
      changes: [],
      withinNoise: false,
      noise: {
        withinNoise: false,
        scoreDelta: -0.25,
        noiseFloor: 0.02,
        sampleSize: 2,
        standardError: 0.01,
        reason: "Score delta -0.250 exceeds noise."
      },
      metrics: {
        baseline: { costUsd: 0.004, totalTokens: 400, durationMs: 800, pricedRuns: 2, totalRuns: 2 },
        candidate: { costUsd: 0.003, totalTokens: 320, durationMs: 650, pricedRuns: 2, totalRuns: 2 },
        delta: { costUsd: -0.001, totalTokens: -80, durationMs: -150 }
      },
      rows: [
        {
          rowId: "row_ok",
          direction: "improved",
          input: "Where is A-1001?",
          reference: "Order A-1001 is shipped.",
          scoreDelta: 0.5,
          baseline: { runId: "r1", score: 0.5, passed: false, output: "Shipped.", costUsd: 0.002, totalTokens: 200, durationMs: 400 },
          candidate: { runId: "r2", score: 1, passed: true, output: "Order A-1001 is shipped.", costUsd: 0.0015, totalTokens: 160, durationMs: 320 }
        },
        {
          rowId: "row_reg",
          direction: "regressed",
          input: "Where is B-2002?",
          reference: "Order B-2002 is delayed.",
          scoreDelta: -1,
          baseline: { runId: "r3", score: 1, passed: true, output: "Order B-2002 is delayed.", costUsd: 0.002, totalTokens: 200, durationMs: 400 },
          candidate: { runId: "r4", score: 0, passed: false, output: "Unknown order.", costUsd: 0.0015, totalTokens: 160, durationMs: 330 }
        }
      ],
      generatedAt: AT
    };
    const f = await fixture({
      "/studio/v1/experiments/cand_1/compare?baseline=base_1": comparePayload
    });

    const regressedJson = await f.run("inspect", "cand_1", "--baseline", "base_1", "--regressed", "--json");
    expect(regressedJson.code).toBe(0);
    expect(regressedJson.stderr).toBe("");
    const parsed = JSON.parse(regressedJson.stdout);
    expect(parsed).toMatchObject({
      mode: "compare",
      experimentId: "cand_1",
      baselineId: "base_1",
      verdict: "worse",
      withinNoise: false,
      regressedOnly: true,
      totalExamples: 2,
      regressedCount: 1
    });
    expect(parsed.examples).toHaveLength(1);
    expect(parsed.examples[0]).toMatchObject({
      rowId: "row_reg",
      direction: "regressed",
      regressed: true,
      input: "Where is B-2002?",
      expected: "Order B-2002 is delayed.",
      baselineOutput: "Order B-2002 is delayed.",
      candidateOutput: "Unknown order.",
      baselineScore: 1,
      candidateScore: 0,
      scoreDelta: -1
    });

    const human = await f.run("inspect", "cand_1", "--baseline", "base_1", "--regressed");
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("cand_1 vs base_1: worse (regressed: 1/2)");
    expect(human.stdout).toContain("row_reg");
    expect(human.stdout).not.toContain("row_ok");
    expect(human.stdout).toContain("input: Where is B-2002?");
    expect(human.stdout).toContain("expected: Order B-2002 is delayed.");
    expect(human.stdout).toContain("baseline: Order B-2002 is delayed.");
    expect(human.stdout).toContain("candidate: Unknown order.");
    expect(human.stdout).toContain("delta -1");
    expect(human.stdout).toContain("metrics: cost $0.0040 -> $0.0030 (-$0.0010)");
  });

  it("supports single-experiment inspect without --baseline and hydrates inputs from dataset", async () => {
    const f = await fixture({
      "/studio/v1/experiments/exp_single": {
        protocol,
        id: "exp_single",
        name: "orders · as written",
        dataset: "orders",
        datasetVersion: 2,
        entryId: "triage",
        preset: null,
        status: "completed",
        total: 2,
        done: 2,
        scored: 2,
        passed: 1,
        score: 0.5,
        createdAt: AT,
        updatedAt: AT,
        endedAt: AT,
        problem: null,
        evaluators: [],
        results: [
          { index: 0, rowId: "r1", status: "scored", runId: "run1", runStatus: "succeeded", score: 1, passed: true, judges: [], error: null, reference: "yes", output: "yes" },
          { index: 1, rowId: "r2", status: "scored", runId: "run2", runStatus: "succeeded", score: 0, passed: false, judges: [], error: null, reference: "no", output: "maybe" }
        ]
      },
      "/studio/v1/datasets/orders": {
        protocol: "studio-datasets/1",
        name: "orders",
        location: null,
        rows: [
          { id: "r1", input: "question-1", output: "yes", source: null, createdAt: AT },
          { id: "r2", input: "question-2", output: "no", source: null, createdAt: AT }
        ]
      }
    });

    const out = await f.run("inspect", "exp_single", "--regressed", "--json");
    expect(out.code).toBe(0);
    const body = JSON.parse(out.stdout);
    expect(body.mode).toBe("single");
    expect(body.datasetVersion).toBe(2);
    expect(body.regressedCount).toBe(1);
    expect(body.examples).toEqual([
      expect.objectContaining({
        rowId: "r2",
        input: "question-2",
        expected: "no",
        candidateOutput: "maybe",
        candidateScore: 0,
        candidatePassed: false
      })
    ]);
  });

  it("supports plural `omega experiments inspect` via CLI main() and rejects invalid flags", async () => {
    const f = await fixture({
      "/studio/v1/experiments/cand_2/compare?baseline=base_2": {
        protocol,
        baselineId: "base_2",
        candidateId: "cand_2",
        entryId: "triage",
        dataset: "orders",
        baselinePreset: null,
        candidatePreset: null,
        status: "unchanged",
        verdict: "same",
        summary: "No changes",
        improvements: 0,
        regressions: 0,
        criticalRegressions: 0,
        changes: [],
        withinNoise: true,
        noise: { withinNoise: true, scoreDelta: 0, noiseFloor: 0.02, sampleSize: 1, standardError: null, reason: "Score delta +0.000 is within noise." },
        rows: [{ rowId: "r1", input: "hello", direction: "unchanged", baseline: { runId: "b", score: 1, passed: true }, candidate: { runId: "c", score: 1, passed: true } }],
        generatedAt: AT
      }
    });

    let captured = "";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      captured += String(chunk);
      return true;
    });
    const prevExit = process.exitCode;
    try {
      process.exitCode = undefined;
      await main(["experiments", "inspect", "cand_2", "--baseline", "base_2", "--regressed", "--server", f.url, "--token-file", f.tokenFile]);
      expect(process.exitCode).toBe(0);
    } finally {
      spy.mockRestore();
      process.exitCode = prevExit;
    }
    expect(captured).toContain("(no regressed examples)");
    expect(captured).toContain("noise: within noise");

    expect((await f.run("inspect")).code).toBe(2);
    expect((await f.run("inspect", "cand_2", "--baseline", "..")).code).toBe(2);
    expect((await f.run("compare", "cand_2", "--baseline", "base_2", "--regressed")).code).toBe(2);
  });
});
