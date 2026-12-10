// A token caller's resolve whose body does not parse at the front's updatedInterruptIds read (malformed JSON) or exceeds
// the read bound is refused before it is forwarded: nothing is decided, no run starts, and the interrupt stays pending.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const LIST = "/studio/v1/interrupts";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function start() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "resolve-parse-refusal-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries", "ask.ts"), `
    import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep } from "@omega/core";
    export const workflow = defineWorkflow({ id: "ask", name: "Ask", steps: [inputStep("input"),
      waitStep("plan", { resumeKey: "plan", reason: "Which plan?" }), outputStep("final")] });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [{ id: "ask", kind: "workflow", module: "./entries/ask.ts", export: "workflow" }] }));
  const token = mintServeToken();
  const server = await startAgentServer({ projectPath: dir, port: 0, token, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanup.push(() => server.close());
  const call = async (method: string, route: string, raw?: string) => {
    const response = await fetch(server.url + route, { method, signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${token}`, ...(raw === undefined ? {} : { "content-type": "application/json" }) }, ...(raw === undefined ? {} : { body: raw }) });
    const text = await response.text();
    let body: any;
    try { body = text === "" ? undefined : JSON.parse(text); } catch { body = undefined; }
    return { status: response.status, body };
  };
  const created = await call("POST", "/studio/v1/runs", JSON.stringify({ entry: "ask", input: "private input" }));
  expect(created.status).toBe(200);
  const runId = created.body.id as string;
  let interruptId = "";
  for (let i = 0; i < 100 && interruptId === ""; i += 1) {
    interruptId = (await call("GET", `${LIST}?runId=${runId}`)).body.interrupts.find((item: any) => item.status === "pending")?.id ?? "";
    if (interruptId === "") await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(interruptId).not.toBe("");
  const state = async () => {
    const runs = (await call("GET", "/studio/v1/runs")).body;
    const found = (await call("GET", `${LIST}?runId=${runId}`)).body.interrupts;
    return { runs: JSON.stringify((runs.runs ?? runs).map((run: any) => run.id).sort()), interrupts: found.map((item: any) => [item.id, item.status]) };
  };
  return { call, runId, interruptId, state };
}

const MALFORMED = ["{", "not json", '{"decision":"answer","answer":"x"', "[1,"];

it("refuses a malformed single or batch resolve with 400 and decides nothing", async () => {
  const f = await start();
  const before = await f.state();
  expect(before.interrupts).toEqual([[f.interruptId, "pending"]]);
  for (const raw of MALFORMED) {
    for (const route of [`${LIST}/${encodeURIComponent(f.interruptId)}/resolve`, `${LIST}/resolve`]) {
      const answer = await f.call("POST", route, raw);
      expect(answer.status, `${route} ${raw}`).toBe(400);
    }
  }
  expect(await f.state()).toEqual(before);
}, 60_000);

it("refuses a resolve body over the read bound and decides nothing", async () => {
  const f = await start();
  const before = await f.state();
  const huge = JSON.stringify({ decision: "answer", answer: "x".repeat(1024 * 1024 + 1), update: { plan: "B" } });
  for (const route of [`${LIST}/${encodeURIComponent(f.interruptId)}/resolve`, `${LIST}/resolve`]) {
    const answer = await f.call("POST", route, huge);
    // The front's own bound answers 413, before anything is forwarded to Studio.
    expect(answer.status, route).toBe(413);
    expect(answer.body.error.code).toBe("payload_too_large");
  }
  expect(await f.state()).toEqual(before);
}, 60_000);
