import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNS_COMMAND_USAGE, runsCommand } from "./runs-command.js";

const dirs: string[] = [], servers: Server[] = [];
const token = "fixture-diff-token-0123456789";
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface FakeCall { kind: "model" | "tool"; name: string; args?: Record<string, unknown>; result?: unknown; asks?: string[]; status?: string }
interface FakeRun {
  id: string; status?: string; output?: unknown; calls: FakeCall[]; state?: Record<string, unknown> | null; live?: boolean;
  tokens?: number; usd?: number | null; wallMs?: number; lane?: string; entry?: string;
  /** The trace tree's nodes as given, in place of the ones made from `calls`. */
  nodes?: Record<string, unknown>[];
}
const usage = { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 };
function runBody(run: FakeRun) {
  return { id: run.id, workflowId: "wf", status: run.status ?? "succeeded", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:10Z",
    threadId: null, entryId: run.entry ?? "support", traceId: `trace-${run.id}`, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:10Z",
    output: run.output ?? null, supersteps: 1, steps: [], checkpoints: [] };
}
function treeBody(run: FakeRun) {
  // As the server answers off the local content lane: no arguments, no result, no model content.
  const local = (run.lane ?? "local") === "local";
  const nodes: Record<string, unknown>[] = run.nodes ?? run.calls.map((call, i) => call.kind === "tool"
    ? { kind: "tool", id: `tool:${i}`, parentId: null, nodeId: "n", occurrence: 1, status: call.status ?? "succeeded", startedAt: null, endedAt: null, offsetMs: null, durationMs: null,
      call: { callId: `c${i}`, toolName: call.name, source: "model", tag: null, status: call.status ?? "succeeded", startedAt: null, durationMs: null, progress: [], error: null,
        arguments: local ? call.args ?? null : null, ...(call.result === undefined || !local ? {} : { result: call.result }) } }
    : { kind: "model", id: `m${i}`, parentId: null, nodeId: "n", occurrence: 1, status: "succeeded", startedAt: null, endedAt: null, offsetMs: null, durationMs: null,
      tokens: usage, cost: { usd: null, pricedCalls: 0, unpriced: [] },
      call: { callId: `c${i}`, model: call.name, turn: i, startedAt: null, durationMs: null, usage: null, costUsd: null,
        toolCalls: (call.asks ?? []).map((name, k) => ({ id: `t${k}`, name })),
        content: call.result === undefined || !local ? null : { promptSource: "agent", prompt: [], response: String(call.result) } } });
  const kinds = nodes.map((node) => Object.hasOwn(node, "kind") ? node["kind"] : undefined);
  return { runId: run.id, status: run.status ?? "succeeded", live: run.live ?? false, contentLane: run.lane ?? "local", throughSeq: 1,
    startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:10Z", wallMs: run.wallMs ?? 10000, agentMs: 1, humanWaitMs: 0, idleMs: 0,
    modelCalls: kinds.filter((kind) => kind === "model").length, toolCalls: kinds.filter((kind) => kind === "tool").length,
    tokens: { ...usage, total: run.tokens ?? 100 }, cost: { usd: run.usd === undefined ? 0.01 : run.usd, pricedCalls: 1, unpriced: [] }, nodes };
}
function stateBody(run: FakeRun) {
  return { runId: run.id, threadId: null, status: run.status ?? "succeeded", checkpointId: null, phase: null, superstep: null,
    values: run.state === undefined ? {} : run.state, next: [], completed: [], output: run.output ?? null };
}

async function fixture(runs: FakeRun[]) {
  const root = fileURLToPath(new URL("../../../.omega/runs-diff/fixtures/", import.meta.url)); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, "case-")); dirs.push(dir);
  vi.stubEnv("OMEGA_HOME", join(dir, "home")); vi.stubEnv("OMEGA_PROFILE", undefined);
  vi.stubEnv("OMEGA_RUNS_SERVER", undefined); vi.stubEnv("OMEGA_RUNS_TOKEN_FILE", undefined);
  const tokenFile = join(dir, "token"); await writeFile(tokenFile, token, { mode: 0o600 });
  const seen: { method: string | undefined; url: string }[] = [];
  const server = createServer((req, res) => {
    const url = req.url ?? "";
    seen.push({ method: req.method, url });
    const match = /^\/studio\/v1\/runs\/([^/]+)(\/trace-tree|\/state)?$/.exec(url);
    const run = match === null ? undefined : runs.find((item) => item.id === decodeURIComponent(match[1]!));
    if (run === undefined) { res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code: "not_found", message: "no" } })); return; }
    if (match![2] === "/state" && run.state === null) { res.writeHead(404); res.end("{}"); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(match![2] === "/trace-tree" ? treeBody(run) : match![2] === "/state" ? stateBody(run) : runBody(run)));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const diff = async (...args: string[]) => {
    let text = "", err = "";
    const code = await runsCommand(["diff", ...args], { stdout: (chunk) => { text += chunk; }, stderr: (chunk) => { err += chunk; } });
    return { code, text, err };
  };
  return { seen, url, diff, connected: (...args: string[]) => diff(...args, "--server", url, "--token-file", tokenFile) };
}

const search = (q: string, result = "found"): FakeCall => ({ kind: "tool", name: "search", args: { q }, result });
const ask = (...names: string[]): FakeCall => ({ kind: "model", name: "model-x", asks: names, result: "text" });
const base = (id: string, over: Partial<FakeRun> = {}): FakeRun => ({ id, output: { answer: "42" }, calls: [ask("search"), search("weather"), ask()], ...over });
// Timed trace-tree nodes: a step, then its tool calls (parentId is the step's id), as the server lists them.
const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
const timed = (kind: string, id: string, nodeId: string, parentId: string | null, from: number, to: number) =>
  ({ kind, id, parentId, nodeId, occurrence: 1, status: "succeeded", startedAt: at(from), endedAt: at(to), offsetMs: from * 1000, durationMs: (to - from) * 1000 });
const stepAt = (nodeId: string, from: number, to: number): Record<string, unknown> => ({ ...timed("step", `step:${nodeId}:1`, nodeId, null, from, to),
  nodeKind: null, input: null, output: null, error: null, agentMs: null, humanWaitMs: 0, modelCalls: 0, toolCalls: 1, tokens: usage, cost: { usd: null, pricedCalls: 0, unpriced: [] } });
const toolAt = (nodeId: string, name: string, q: string, from: number, to: number): Record<string, unknown> => ({
  ...timed("tool", `tool:${nodeId}-${name}-${q}`, nodeId, `step:${nodeId}:1`, from, to),
  call: { callId: `${nodeId}-${name}-${q}`, toolName: name, source: "model", tag: null, status: "succeeded", startedAt: at(from), durationMs: (to - from) * 1000,
    progress: [], error: null, arguments: { q }, result: "ok" } });

describe("runs diff", () => {
  it("identical runs give exit 0", async () => {
    const f = await fixture([base("a"), base("b")]);
    const result = await f.connected("a", "b");
    expect(result.code).toBe(0);
    expect(result.text).toContain("Result: equivalent");
    expect(result.text).toContain("Final output: equal");
    expect(result.err).toBe("");
  });

  it("reports the first divergence at a changed tool argument", async () => {
    const f = await fixture([base("a"), base("b", { calls: [ask("search"), search("climate"), ask()] })]);
    const result = await f.connected("a", "b", "--json");
    expect(result.code).toBe(1);
    const report = JSON.parse(result.text);
    expect(report.firstDivergence.index).toBe(1);
    expect(report.firstDivergence.a).toMatchObject({ kind: "tool", name: "search", arguments: { q: "weather" } });
    expect(report.firstDivergence.b).toMatchObject({ kind: "tool", name: "search", arguments: { q: "climate" } });
    const human = await f.connected("a", "b");
    expect(human.text).toContain("same up to step 1");
    expect(human.text).toContain("step 2  A: tool search");
  });

  it("reports a different tool as the divergence and lists tools used by one side", async () => {
    const f = await fixture([base("a"), base("b", { calls: [ask("search"), { kind: "tool", name: "lookup", args: { q: "weather" }, result: "x" }, ask()] })]);
    const report = JSON.parse((await f.connected("a", "b", "--json")).text);
    expect(report.firstDivergence.index).toBe(1);
    expect(report.tools.onlyA).toEqual(["search"]);
    expect(report.tools.onlyB).toEqual(["lookup"]);
    const human = await f.connected("a", "b");
    expect(human.text).toContain("only in A: search");
    expect(human.text).toContain("only in B: lookup");
  });

  it("reports a different model tool choice as the divergence", async () => {
    const f = await fixture([base("a"), base("b", { calls: [ask("lookup"), search("weather"), ask()] })]);
    const report = JSON.parse((await f.connected("a", "b", "--json")).text);
    expect(report.firstDivergence.index).toBe(0);
    expect(report.firstDivergence.a.toolChoice).toEqual(["search"]);
    expect(report.firstDivergence.b.toolChoice).toEqual(["lookup"]);
  });

  it("treats a model-only change as the same calls with different totals", async () => {
    const swapped = base("b", { tokens: 150, usd: 0.02, calls: [{ ...ask("search"), name: "model-y" }, search("weather"), { ...ask(), name: "model-y" }] });
    const f = await fixture([base("a"), swapped]);
    const result = await f.connected("a", "b", "--json");
    const report = JSON.parse(result.text);
    expect(result.code).toBe(0);
    expect(report.firstDivergence).toBeNull();
    expect(report.a.models).toEqual(["model-x"]);
    expect(report.b.models).toEqual(["model-y"]);
    expect(report.delta.tokens).toEqual({ delta: 50, percent: 50 });
    expect(report.delta.costUsd.delta).toBeCloseTo(0.01);
  });

  it("shows a capped line diff when the outputs differ", async () => {
    const long = (word: string) => ({ lines: Array.from({ length: 400 }, (_, i) => `${word}-${i}`) });
    const f = await fixture([base("a", { output: long("left") }), base("b", { output: long("right") })]);
    const result = await f.connected("a", "b");
    expect(result.code).toBe(1);
    expect(result.text).toContain("Final output: differ");
    expect(result.text).toContain("  - ");
    const shown = result.text.split("\n").filter((line) => line.startsWith("  - ") || line.startsWith("  + "));
    expect(shown.length).toBeGreaterThan(150); expect(shown.length).toBeLessThanOrEqual(200);
    expect(result.text).toMatch(/… \d+ more lines not shown/);
    const small = await fixture([base("a", { output: { answer: "42" } }), base("b", { output: { answer: "43" } })]);
    const report = JSON.parse((await small.connected("a", "b", "--json")).text);
    expect(report.outputEqual).toBe(false);
    expect(report.outputDiff).toContain('-   "answer": "42"');
    expect(report.outputDiff).toContain('+   "answer": "43"');
  });

  it("compares a run that is still running as far as it got", async () => {
    const f = await fixture([base("a"), base("b", { status: "running", live: true, calls: [ask("search"), search("weather")] })]);
    const result = await f.connected("a", "b");
    expect(result.text).toContain("B is still running; compared as far as it got.");
    expect(result.code).toBe(1);
  });

  it("exits 3 for a missing run with the run named", async () => {
    const f = await fixture([base("a")]);
    const result = await f.connected("a", "ghost");
    expect(result.code).toBe(3);
    expect(result.text).toBe("");
    expect(result.err).toContain("No run ghost on the server.");
  });

  it("gives the --json shape", async () => {
    const f = await fixture([base("a", { state: { x: 1, y: 2 } }), base("b", { output: { answer: "43" }, state: { x: 1, y: 3, z: 4 } })]);
    const result = await f.connected("a", "b", "--json");
    const report = JSON.parse(result.text);
    expect(Object.keys(report).sort()).toEqual(["a", "argumentsCompared", "b", "callCounts", "delta", "equivalent", "firstDivergence", "outputDiff", "outputEqual",
      "stateKeysChanged", "tools"]);
    expect(report.a).toMatchObject({ id: "a", status: "succeeded", entry: "support", tokens: 100, modelCalls: 2, toolCalls: 1 });
    expect(report.stateKeysChanged).toEqual(["y", "z"]);
    expect(report.equivalent).toBe(false);
    expect(result.text.trim().split("\n")).toHaveLength(1);
  });

  it("names the state keys that differ and shows their values only with --show-io", async () => {
    const f = await fixture([base("a", { state: { x: 1, y: "old" } }), base("b", { state: { x: 1, y: "new" } })]);
    const plain = await f.connected("a", "b");
    expect(plain.text).toContain("keys that differ: y");
    expect(plain.text).not.toContain('"old"');
    const shown = await f.connected("a", "b", "--show-io");
    expect(shown.text).toContain('y  A: "old"');
    expect(shown.text).toContain('y  B: "new"');
  });

  it("never prints the bearer or a secret-shaped value", async () => {
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai-env-value-for-masking");
    const leaky = `token ${token} and key synthetic-openai-env-value-for-masking`;
    const f = await fixture([base("a", { output: { note: leaky }, calls: [search("weather", leaky)] }), base("b", { output: { note: "clean" }, calls: [search("climate", leaky)] })]);
    for (const args of [[], ["--json"], ["--show-io"]]) {
      const result = await f.connected("a", "b", ...args);
      expect(result.text + result.err).not.toContain(token);
      expect(result.text + result.err).not.toContain("synthetic-openai-env-value-for-masking");
      expect(result.text.length).toBeGreaterThan(0);
    }
  });

  it("exits 2 for usage errors before any request", async () => {
    const f = await fixture([base("a"), base("b")]);
    const cases = [["a"], ["a", "b", "c"], ["a", "b", "--bogus"], ["a", "b", "--json", "--json"], ["a", "b", "--max-steps", "0"],
      ["a", "b", "--max-steps", "x"], ["a", "b", "--timeout", "0"], ["a", "b", "--max-steps"]];
    for (const args of cases) {
      const result = await f.connected(...args);
      expect(result.code, JSON.stringify(args)).toBe(2);
      expect(result.text).toBe("");
      expect(result.err).toMatch(/^error: /);
    }
    const unconnected = await f.diff("a", "b");
    expect(unconnected.code).toBe(2);
    expect(f.seen).toHaveLength(0);
  });

  it("reads only, with the bearer on every request", async () => {
    const f = await fixture([base("a"), base("b")]);
    await f.connected("a", "b");
    expect(f.seen.map((r) => r.method)).toEqual(Array(6).fill("GET"));
    expect(f.seen.map((r) => r.url)).toEqual(["/studio/v1/runs/a", "/studio/v1/runs/a/trace-tree", "/studio/v1/runs/a/state",
      "/studio/v1/runs/b", "/studio/v1/runs/b/trace-tree", "/studio/v1/runs/b/state"]);
  });

  it("compares the rest when a run has no state route", async () => {
    const f = await fixture([base("a", { state: null }), base("b")]);
    const result = await f.connected("a", "b");
    expect(result.code).toBe(0);
    expect(result.text).toContain("(state not available for both runs)");
  });

  it("does not call truncated runs of different lengths equivalent", async () => {
    const long = base("a", { calls: [ask("search"), search("weather"), ask(), search("more"), ask()] });
    const short = base("b", { calls: [ask("search"), search("weather"), ask()] });
    const f = await fixture([long, short]);
    const result = await f.connected("a", "b", "--max-steps", "2", "--json");
    const report = JSON.parse(result.text);
    expect(result.code).toBe(1);
    expect(report.equivalent).toBe(false);
    expect(report.truncatedAt).toBe(2);
    expect(report.callCounts).toEqual({ a: 5, b: 3 });
    expect((await f.connected("a", "b", "--max-steps", "2")).text).toContain("A has 5 steps and B has 3");
  });

  it("shows the lines when outputs differ only in type", async () => {
    const f = await fixture([base("a", { output: "1" }), base("b", { output: 1 })]);
    const report = JSON.parse((await f.connected("a", "b", "--json")).text);
    expect(report.outputEqual).toBe(false);
    expect(report.outputDiff.length).toBeGreaterThan(0);
  });

  it("never calls a comparison cut by --max-steps equivalent", async () => {
    const calls = (q: string) => [ask("search"), search("weather"), ask("search"), search(q), ask()];
    const f = await fixture([base("a", { calls: calls("more") }), base("b", { calls: calls("less") })]);
    const result = await f.connected("a", "b", "--max-steps", "2", "--json");
    expect(result.code).toBe(1);
    const report = JSON.parse(result.text);
    expect(report.equivalent).toBe(false);
    expect(report.truncatedAt).toBe(2);
    expect(report.firstDivergence).toBeNull();
    const human = await f.connected("a", "b", "--max-steps", "2");
    expect(human.code).toBe(1);
    expect(human.text).toContain("Result: different");
  });

  it("says in --json and in the text when tool arguments were not compared", async () => {
    const f = await fixture([base("a", { lane: "off" }), base("b", { lane: "off", calls: [ask("search"), search("climate"), ask()] })]);
    const result = await f.connected("a", "b", "--json");
    expect(result.code).toBe(0);
    const report = JSON.parse(result.text);
    expect(report.argumentsCompared).toBe(false);
    expect(report.a).toMatchObject({ contentLane: "off" });
    expect(report.b).toMatchObject({ contentLane: "off" });
    expect((await f.connected("a", "b")).text).toContain("Result: equivalent (tool arguments were not compared");
    const local = await fixture([base("a"), base("b")]);
    const both = JSON.parse((await local.connected("a", "b", "--json")).text);
    expect(both.argumentsCompared).toBe(true);
    expect(both.a).toMatchObject({ contentLane: "local" });
  });

  it("does not call runs that ended differently equivalent", async () => {
    const f = await fixture([base("a"), base("b", { status: "failed" })]);
    const result = await f.connected("a", "b", "--json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.text).equivalent).toBe(false);
  });

  it("does not call runs that are still running equivalent", async () => {
    const f = await fixture([base("a", { status: "running", live: true }), base("b", { status: "running", live: true })]);
    const result = await f.connected("a", "b");
    expect(result.code).toBe(1);
    expect(result.text).toContain("Result: different");
  });

  it("reports a refused tool call against one that ran as the divergence", async () => {
    const refused: FakeCall = { kind: "tool", name: "search", args: { q: "weather" }, status: "not-run" };
    const f = await fixture([base("a"), base("b", { calls: [ask("search"), refused, ask()] })]);
    const result = await f.connected("a", "b", "--json");
    expect(result.code).toBe(1);
    const report = JSON.parse(result.text);
    expect(report.firstDivergence.index).toBe(1);
    expect(report.firstDivergence.b).toMatchObject({ kind: "tool", name: "search", status: "not-run" });
  });

  it("reads run answers over 1 MiB, up to 32 MiB", async () => {
    const big = "x".repeat(2 * 1048576);
    const calls = [ask("search"), search("weather", big), ask()];
    const f = await fixture([base("a", { calls }), base("b", { calls })]);
    const result = await f.connected("a", "b");
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const huge = await fixture([base("a", { output: "y".repeat(33 * 1048576) }), base("b")]);
    const over = await huge.connected("a", "b");
    expect(over.code).toBe(3);
    expect(over.err).toContain("exceeds 32 MiB");
  });

  it("treats a state answer past the JSON bounds as not available", async () => {
    let deep: unknown = 1;
    for (let i = 0; i < 80; i++) deep = { d: deep };
    const f = await fixture([base("a", { state: { deep } }), base("b", { state: { deep } })]);
    const result = await f.connected("a", "b");
    expect(result.text).toContain("(state not available for both runs)");
    expect(result.code).toBe(0);
  });

  it("compares parallel steps and parallel calls in one order, whichever began first", async () => {
    const left = (from: number) => [stepAt("left", from, 5), toolAt("left", "search", "x", from, 4)];
    const right = (from: number) => [stepAt("right", from, 6), toolAt("right", "lookup", "y", from + 1, 5)];
    const steps = await fixture([base("a", { calls: [], nodes: [...left(1), ...right(2)] }), base("b", { calls: [], nodes: [...right(1), ...left(2)] })]);
    const report = JSON.parse((await steps.connected("a", "b", "--json")).text);
    expect(report.firstDivergence).toBeNull();
    expect(report.equivalent).toBe(true);
    const fan = (order: string[]) => [stepAt("fan", 1, 9), ...order.map((q) => toolAt("fan", "search", q, 2, 6))];
    const calls = await fixture([base("a", { calls: [], nodes: fan(["x", "y"]) }), base("b", { calls: [], nodes: fan(["y", "x"]) })]);
    expect((await calls.connected("a", "b")).code).toBe(0);
  });

  it("still reports steps that ran one after the other in a different order", async () => {
    const a = [stepAt("left", 1, 3), toolAt("left", "search", "x", 1, 2), stepAt("right", 4, 6), toolAt("right", "lookup", "y", 4, 5)];
    const b = [stepAt("right", 1, 3), toolAt("right", "lookup", "y", 1, 2), stepAt("left", 4, 6), toolAt("left", "search", "x", 4, 5)];
    const f = await fixture([base("a", { calls: [], nodes: a }), base("b", { calls: [], nodes: b })]);
    const result = await f.connected("a", "b", "--json");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.text).firstDivergence.index).toBe(0);
  });

  it("lists diff in the runs usage", () => {
    expect(RUNS_COMMAND_USAGE.some((line) => line.startsWith("omega runs diff <runA> <runB>"))).toBe(true);
  });
});
