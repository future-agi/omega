// A run from a checkpoint while the run that holds it is still running, and the join of a run beside a checkpoint id.
// Real startAgentServer on the serve fixture plus one slow entry that holds two checkpoints for a few seconds.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-wire-token-0000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-checkpoint-live-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8"));
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, entries: [...manifest.entries, { id: "slow", kind: "workflow", module: "./entries/slow.ts", export: "workflow" }] }));
  await writeFile(path.join(dir, "entries/slow.ts"), `
    import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
    const nap = (name: string, ms: number) => tool({ name, description: "Wait, then return.", inputSchema: { ms: "number" }, execute: async () => { await new Promise((resolve) => setTimeout(resolve, ms)); return { ms }; } });
    export const workflow = defineWorkflow({ id: "slow", name: "Slow", steps: [inputStep("input"), toolStep("first", nap("first", 100), { arguments: { ms: 100 } }), toolStep("second", nap("second", 6000), { arguments: { ms: 6000 } }), outputStep("final")] });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(server.url + route, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "x-api-key": TOKEN, authorization: `Bearer ${TOKEN}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  const twoTurns = async (threadId: string) => {
    expect((await call("POST", "/threads", { thread_id: threadId })).status).toBe(200);
    for (const name of ["Ada", "Bo"]) expect((await call("POST", `/threads/${threadId}/runs/wait`, { assistant_id: "greet", input: { name } })).status).toBe(200);
    const history = (await call("POST", `/threads/${threadId}/history`, { limit: 50 })).json as Array<{ checkpoint: { checkpoint_id: string } }>;
    const ids = history.map(item => item.checkpoint.checkpoint_id);
    return { head: ids[0]!, earlier: ids.at(-1)! };
  };
  return { call, twoTurns };
}

describe("a run from a checkpoint beside a run still in flight", () => {
  it("an earlier checkpoint of a run that is still running is 409 and starts nothing, on the wire and on /studio/v1", async () => {
    const { call } = await serve();
    expect((await call("POST", "/threads", { thread_id: "cp-live" })).status).toBe(200);
    const live = await call("POST", "/threads/cp-live/runs", { assistant_id: "slow", input: { go: true } });
    expect(live.status).toBe(200);
    const runId = live.json.run_id as string;
    let items: Array<{ checkpoint: { id: string } }> = [];
    for (let attempt = 0; attempt < 60 && items.length < 2; attempt += 1) {
      items = (await call("GET", `/studio/v1/runs/${runId}/checkpoints`)).json.items;
      if (items.length < 2) await new Promise(resolve => setTimeout(resolve, 100));
    }
    expect(items.length, "the running run holds two checkpoints").toBeGreaterThanOrEqual(2);
    expect((await call("GET", `/threads/cp-live/runs/${runId}`)).json.status).toBe("running");
    const count = async () => (await call("GET", "/threads/cp-live/runs?limit=100")).json.length as number;
    const before = await count();
    const earlier = items.at(-1)!.checkpoint.id;
    expect(earlier).not.toBe(items[0]!.checkpoint.id);
    expect(await call("POST", "/threads/cp-live/runs", { assistant_id: "slow", input: { go: true }, checkpoint_id: earlier, multitask_strategy: "enqueue" }))
      .toMatchObject({ status: 409, json: { detail: "Thread is busy with a run. Wait for it to finish or choose a different multitask strategy." } });
    expect(await call("POST", "/studio/v1/threads/cp-live/runs", { input: { go: true }, checkpointId: earlier }))
      .toMatchObject({ status: 409, json: { error: { code: "thread_busy" } } });
    expect(await count()).toBe(before);
    await call("POST", `/threads/cp-live/runs/${runId}/cancel`);
  });
});

describe("the join of a run", () => {
  it("answers a checkpoint_id or checkpoint query with one fixed 422, whichever checkpoint it names", async () => {
    const { call, twoTurns } = await serve();
    const mine = await twoTurns("cp-join");
    const other = await twoTurns("cp-join-other");
    const run = (await call("GET", "/threads/cp-join/runs?limit=1")).json[0].run_id as string;
    const answers: string[] = [];
    for (const id of [mine.head, mine.earlier, other.earlier, "no-such-checkpoint"]) {
      for (const query of [`checkpoint_id=${encodeURIComponent(id)}`, `checkpoint=${encodeURIComponent(id)}`]) {
        const answer = await call("GET", `/threads/cp-join/runs/${run}/join?${query}`);
        expect(answer, query).toMatchObject({ status: 422, json: { detail: "Invalid LangGraph request" } });
        expect(answer.text).not.toContain(id);
        answers.push(answer.text);
      }
    }
    expect(new Set(answers).size).toBe(1);
    expect((await call("GET", `/threads/cp-join/runs/${run}/join`)).status).toBe(200);
  });
});
