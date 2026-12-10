import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { startStudioServer, StudioDevStore } from "@omega/studio";
// The CLI package does not depend on @omega/studio-protocol; the saved record is plain JSON.
type StudioExperiment = Record<string, unknown>;
import { experimentCommand } from "./experiment-command.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
// Persist completed records, not simulated HTTP responses. The real route compares their checks with
// core's compareWorkflowEvalRuns; the entry supplies the workflow fallback for expired run records.
async function studio(wrongToken = false) {
  const dir = await mkdtemp(join(tmpdir(), "omega-experiment-e2e-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = join(dir, "studio.sqlite"), folder = join(`${location}.sidecars`, "experiments");
  const store = await StudioDevStore.open({ location });
  cleanups.push(async () => { await store.close(); });
  await mkdir(folder, { recursive: true });
  const record = (id: string, score: number): StudioExperiment => ({
    protocol: "studio-experiments/1", id, name: id, dataset: "examples", entryId: "check", preset: null,
    status: "completed", total: 1, done: 1, scored: 1, passed: score, score,
    createdAt: "2026-11-17T00:00:00.000Z", updatedAt: "2026-11-17T00:00:00.000Z", endedAt: "2026-11-17T00:00:00.000Z", problem: null,
    evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }],
    results: [{ index: 0, rowId: "case-1", status: "scored", runId: null, runStatus: "succeeded", score,
      passed: score === 1, error: null, judges: [{ id: "workflow.status", kind: "workflow.status", score,
        passed: score === 1, required: true, weight: 1, reason: "Saved result" }] }],
  });
  for (const experiment of [record("baseline", 0), record("candidate", 1)]) {
    await writeFile(join(folder, `${experiment.id}.json`), JSON.stringify({ ...experiment, owner: { pid: process.pid, server: "e2e" } }));
  }
  const workflow: AgentWorkflow = { id: "check", name: "Check", entryNodeIds: ["input"], outputNodeId: "output",
    nodes: [{ id: "input", kind: "input" }, { id: "output", kind: "output" }], edges: [{ id: "input-output", source: "input", target: "output" }] };
  const token = randomBytes(32).toString("base64url");
  const server = await startStudioServer({ token, devStore: store, project: { name: "experiment-e2e", root: dir, source: "manifest", secretValues: [],
    entries: [{ id: "check", kind: "workflow", label: "Check", source: { module: "./check.ts", export: "workflow" },
      body: { workflow, agents: [], tools: [] } }] } });
  cleanups.push(() => server.close());
  const suppliedToken = wrongToken ? randomBytes(32).toString("base64url") : token, tokenFile = join(dir, "token");
  await writeFile(tokenFile, `${suppliedToken}\n`, { mode: 0o600 });
  const run = async (...args: string[]) => {
    let text = "", error = "";
    const code = await experimentCommand([...args, "--server", server.url, "--token-file", tokenFile], {
      stdout: { write: (chunk: string | Uint8Array) => { text += String(chunk); return true; } },
      stderr: { write: (chunk: string | Uint8Array) => { error += String(chunk); return true; } },
    });
    return { code, text, error };
  };
  return { run, token, suppliedToken };
}

describe("experiment reads against real Studio routes", () => {
  it("lists stored summaries and gets every case", async () => {
    const s = await studio(), list = await s.run("list", "--json");
    expect(list.code).toBe(0); expect(JSON.parse(list.text)).toMatchObject({ protocol: "studio-experiments/1", experiments: [
      { id: "candidate", status: "completed" }, { id: "baseline", status: "completed" },
    ] });
    const get = await s.run("get", "candidate", "--json"); expect(get.code).toBe(0);
    expect(JSON.parse(get.text)).toMatchObject({ id: "candidate", results: [{ rowId: "case-1", score: 1, passed: true }] });
    expect((await s.run("get", "candidate")).text).toContain("case-1");
  });
  it("compares both directions using the real comparison engine", async () => {
    const s = await studio();
    const better = await s.run("compare", "candidate", "--baseline", "baseline", "--json");
    expect(better.code, better.error).toBe(0); expect(JSON.parse(better.text)).toMatchObject({
      baselineId: "baseline", candidateId: "candidate", verdict: "better",
      rows: [{ rowId: "case-1", baseline: { score: 0, passed: false }, candidate: { score: 1, passed: true }, direction: "improved" }],
    });
    const worse = await s.run("compare", "baseline", "--baseline", "candidate");
    expect(worse.code, worse.error).toBe(0); expect(worse.text).toContain("worse");
  });
  it("reports missing records with exit 1", async () => {
    const s = await studio();
    expect((await s.run("get", "missing")).code).toBe(1);
    expect((await s.run("compare", "candidate", "--baseline", "missing")).code).toBe(1);
  });
  it("refuses a wrong bearer without exposing either token", async () => {
    const s = await studio(true), actual = await s.run("list");
    expect(actual.code).toBe(1); expect(actual.text + actual.error).not.toContain(s.token);
    expect(actual.text + actual.error).not.toContain(s.suppliedToken);
  });
});
