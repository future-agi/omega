// `GET /studio/v1/threads/{threadId}/totals` through the real /studio/v1 routes, in process, on a file-backed dev store:
// the conversation's numbers are the sum of its runs' own totals (`getRunTotals`), never a second reading of the events.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { STUDIO_PICO_PER_USD, StudioClient, StudioClientError, getRunTotals, type StudioRunTotals, type StudioThreadTotals } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { sumThreadTotals, threadTotalsLimit } from "./thread-totals.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function entry(gate?: Promise<void>): StudioProjectEntry {
  const model = functionModel({ id: "thread-totals-scripted-deterministic", respond: async () => { await gate; return "ok"; } });
  const reply = agent({ id: "reply-agent", name: "Reply", model: model.id, instructions: "Reply.", memory: false });
  const definition = defineWorkflow({
    id: "reply", name: "Reply", steps: [inputStep("input"), agentStep("reply", reply), outputStep("final")],
    edges: [workflowEdge("input", "reply"), workflowEdge("reply", "final")]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const workflow = definition.workflow;
  return {
    id: "reply", kind: "workflow", label: "reply", source: { module: "./entries/reply.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function start(gate?: Promise<void>) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-thread-totals-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "thread-totals", root: dir, source: "manifest", secretValues: [], entries: [entry(gate)] };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return Object.assign(new StudioClient({ baseUrl: server.url, token: server.token }), { devStore });
}

const read = (client: StudioClient, threadId: string) =>
  client.send<StudioThreadTotals>("GET", `/studio/v1/threads/${encodeURIComponent(threadId)}/totals`);

const tokens = (total: number, reportedCalls: number) => ({ input: total, output: 0, reasoning: 0, total, reportedCalls });
function run(id: string, over: Partial<StudioRunTotals>): StudioRunTotals {
  return {
    runId: id, status: "succeeded", live: false, startedAt: null, endedAt: null, wallMs: 0, agentMs: 0, humanWaitMs: 0, idleMs: 0, waits: 0,
    modelCalls: 0, toolCalls: 0, models: [], tokens: tokens(0, 0), cost: { usd: null, pricedCalls: 0, unpriced: [] }, steps: [], ...over
  };
}

describe("thread totals", () => {
  it("sums two settled runs and keeps unpriced reasons", async () => {
    const client = await start();
    const thread = await client.createThread({ entryId: "reply" });
    const first = await client.runOnThread(thread.id, { input: { question: "one" } });
    const second = await client.runOnThread(thread.id, { input: { question: "two" } });
    const totals = await read(client, thread.id);
    const parts = await Promise.all([first.id, second.id].map((id) => getRunTotals(client, id)));
    expect(totals).toMatchObject({
      threadId: thread.id, turns: 2,
      wallMs: parts[0]!.wallMs + parts[1]!.wallMs, agentMs: parts[0]!.agentMs + parts[1]!.agentMs,
      humanWaitMs: parts[0]!.humanWaitMs + parts[1]!.humanWaitMs,
      modelCalls: parts[0]!.modelCalls + parts[1]!.modelCalls, toolCalls: parts[0]!.toolCalls + parts[1]!.toolCalls
    });
    expect(totals.modelCalls).toBeGreaterThan(0);
    expect(totals.tokens.total).toBe(parts[0]!.tokens.total + parts[1]!.tokens.total);
    expect(totals.cost.pricedCalls).toBe(parts[0]!.cost.pricedCalls + parts[1]!.cost.pricedCalls);
    expect(totals.cost.unpriced.reduce((sum, item) => sum + item.calls, 0))
      .toBe(parts.flatMap((part) => part.cost.unpriced).reduce((sum, item) => sum + item.calls, 0));
  });

  it("answers 404 for a thread this server does not have", async () => {
    const client = await start();
    await expect(read(client, "thread_missing")).rejects.toMatchObject({ status: 404 });
    await expect(read(client, "thread_missing")).rejects.toBeInstanceOf(StudioClientError);
  });

  it("an empty thread has no turns and no cost", async () => {
    const client = await start();
    const thread = await client.createThread({ entryId: "reply" });
    expect(await read(client, thread.id)).toMatchObject({
      threadId: thread.id, turns: 0, wallMs: 0, agentMs: 0, humanWaitMs: 0, modelCalls: 0, toolCalls: 0,
      tokens: { total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }
    });
  });
});

describe("thread totals bounds", () => {
  it("reads only the newest 500 runs and says truncated", async () => {
    const before = threadTotalsLimit.maxRuns;
    threadTotalsLimit.maxRuns = 2;
    cleanups.push(() => { threadTotalsLimit.maxRuns = before; });
    const client = await start();
    const thread = await client.createThread({ entryId: "reply" });
    const runs = [];
    for (const question of ["one", "two", "three"]) runs.push(await client.runOnThread(thread.id, { input: { question } }));
    const totals = await read(client, thread.id);
    const newest = await Promise.all(runs.slice(1).map((item) => getRunTotals(client, item.id)));
    expect(before).toBe(500);
    expect(totals).toMatchObject({ turns: 2, truncated: true, running: 0, modelCalls: newest[0]!.modelCalls + newest[1]!.modelCalls });
    threadTotalsLimit.maxRuns = 3;
    expect(await read(client, thread.id)).toMatchObject({ turns: 3, truncated: false });
  });

  it("leaves a running run out and counts it in running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    cleanups.push(() => release());
    const client = await start(gate);
    const thread = await client.createThread({ entryId: "reply" });
    const running = await client.runOnThread(thread.id, { input: { question: "stuck" } }, { background: true });
    const totals = await read(client, thread.id);
    expect(totals).toMatchObject({ turns: 0, running: 1, truncated: false, wallMs: 0, agentMs: 0, modelCalls: 0 });
    release();
    await client.join(running.id);
    expect(await read(client, thread.id)).toMatchObject({ turns: 1, running: 0 });
  });

  it("skips a run link with no stored record", async () => {
    const client = await start();
    const thread = await client.createThread({ entryId: "reply" });
    await client.runOnThread(thread.id, { input: { question: "one" } });
    client.devStore.threads.link({ runId: "run_with_no_record", threadId: thread.id, entryId: "reply", createdAt: new Date().toISOString() });
    expect(await read(client, thread.id)).toMatchObject({ turns: 1, running: 0, truncated: false });
  });
});

describe("sumThreadTotals", () => {
  it("adds whole picodollars, merges unpriced rows by model and reason, and leaves usd null when nothing is priced", () => {
    const a = run("a", {
      wallMs: 1000, agentMs: 800, humanWaitMs: 200, modelCalls: 2, toolCalls: 1, tokens: tokens(10, 1),
      cost: { usd: 0.1, pricedCalls: 1, unpriced: [{ model: "m", calls: 1, reason: "no-usage", pricedNow: false }] }
    });
    const b = run("b", {
      wallMs: 500, agentMs: 500, modelCalls: 1, tokens: tokens(5, 0),
      cost: { usd: 0.2, pricedCalls: 1, unpriced: [{ model: "m", calls: 2, reason: "no-usage", pricedNow: true }, { model: "n", calls: 1, reason: "no-price", pricedNow: false }] }
    });
    const sum = sumThreadTotals("t1", [a, b]);
    expect(sum).toMatchObject({ threadId: "t1", turns: 2, wallMs: 1500, agentMs: 1300, humanWaitMs: 200, modelCalls: 3, toolCalls: 1 });
    expect(sum.tokens).toEqual({ input: 15, output: 0, reasoning: 0, total: 15, reportedCalls: 1 });
    expect(Math.round(sum.cost.usd! * STUDIO_PICO_PER_USD)).toBe(Math.round(0.3 * STUDIO_PICO_PER_USD));
    expect(sum.cost.usd).toBe(0.3);
    expect(sum.cost.pricedCalls).toBe(2);
    expect(sum.cost.unpriced).toEqual([
      { model: "m", calls: 3, reason: "no-usage", pricedNow: true }, { model: "n", calls: 1, reason: "no-price", pricedNow: false }
    ]);
    expect(sumThreadTotals("t2", [run("c", {})]).cost.usd).toBeNull();
  });

  it("keeps every picodollar of a thread past 2^53 picodollars", () => {
    // Float picodollars round 16000 + 3e-12 back to 16000; the 3 pico are visible on the binary64 wire.
    const runs = [8000, 8000, 1e-12, 1e-12, 1e-12].map((usd, i) => run(`r${i}`, { cost: { usd, pricedCalls: 1, unpriced: [] } }));
    expect(sumThreadTotals("t3", runs).cost.usd).toBe(16000.000000000004);
  });
});
