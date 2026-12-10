// WB19: runs.cancel honors the SDK's wait flag (test/langgraph-sdk-conformance.md, cancel row).
// With wait=0 the wire answers 204 before the executing step settles, not after the gate opens.
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { fromLangGraphCancel, fromLangGraphCancelMany, LangGraphRequestError } from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-wire-token-0000000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("WB19-TRANSLATE-normalizes single cancel wait without changing cancel-many action", () => {
  for (const [query, wait] of [
    ["wait=0&action=interrupt", "false"], ["wait=1", "true"], ["wait=false", "false"], ["wait=true", "true"]
  ] as const) {
    const translated = new URLSearchParams(fromLangGraphCancel(new URLSearchParams(query)));
    expect.soft([...translated].sort(), query).toEqual([["action", "interrupt"], ["wait", wait]]);
  }
  expect.soft(fromLangGraphCancel(new URLSearchParams())).toBe("action=interrupt");
  for (const query of ["wait=maybe", "wait=0&wait=1"]) {
    const translate = () => fromLangGraphCancel(new URLSearchParams(query));
    expect.soft(translate, `invalid ${query} should throw LangGraphRequestError (422)`).toThrow(
      expect.toSatisfy((error: unknown) => error instanceof LangGraphRequestError && error.status === 422)
    );
  }
  expect(fromLangGraphCancelMany({ run_ids: ["r1"] }, new URLSearchParams("wait=0&action=rollback")))
    .toEqual({ runIds: ["r1"], action: "rollback" });
});

/** A serve fixture whose `gated` entry holds its tool step (and its cancellation) until `release` exists. */
async function gatedServer() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-wire-cancel-wait-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const started = path.join(dir, "started");
  const release = path.join(dir, "release");
  const manifestPath = path.join(dir, "omega.studio.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.entries.push({ id: "gated", kind: "workflow", module: "./entries/gated.ts", export: "workflow" });
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(path.join(dir, "entries/gated.ts"), `
    import { existsSync } from "node:fs";
    import { writeFile } from "node:fs/promises";
    import { setTimeout as sleep } from "node:timers/promises";
    import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";

    let held: Promise<void> | undefined;
    const hold = tool({
      name: "hold", description: "Hold the step open until the test releases it.", inputSchema: {},
      annotations: { idempotent: true },
      execute: async () => {
        held = (async () => {
          await writeFile(${JSON.stringify(started)}, "");
          while (!existsSync(${JSON.stringify(release)})) await sleep(20);
        })();
        await held;
        return { released: true };
      }
    });
    // Core races node execution against abort, so ignoring abort in the tool only holds its body.
    // Hold the attempt's terminal trace on the same gate so cancellation itself cannot settle early.
    const trace = new InMemoryTraceSink();
    const record = trace.record.bind(trace);
    trace.record = async (event) => {
      if (event.kind === "workflow.failed") await held;
      record(event);
    };
    export const workflow = defineWorkflow({
      id: "gated", name: "Gated", steps: [inputStep("input"), toolStep("hold", hold, { arguments: {} }), outputStep("final")]
    });
    export const app = createOmega({ trace });
  `);
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const call = (method: string, route: string, body?: unknown, signal = AbortSignal.timeout(8_000)) => fetch(server.url + route, {
    method, signal, headers: { "x-api-key": TOKEN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { call, started, release };
}

it("WB19-WIRE-wait=0 returns 204 before the held step settles", { timeout: 45_000 }, async () => {
  const { call, started, release } = await gatedServer();
  const thread = await call("POST", "/threads", { thread_id: "wb19" });
  expect(thread.status).toBe(200);
  await thread.text();
  let runPath: string;
  try {
    const run = await call("POST", "/threads/wb19/runs", { assistant_id: "gated", input: { go: true } });
    expect(run.status).toBe(200);
    const { run_id: runId } = await run.json() as { run_id: string };
    runPath = `/threads/wb19/runs/${runId}`;
    await expect.poll(() => existsSync(started), { timeout: 8_000, interval: 20 }).toBe(true);

    const status = await call("POST", `${runPath}/cancel?wait=0&action=interrupt`, undefined, AbortSignal.timeout(3_000))
      .then(response => response.status, (error: unknown) => {
        if (error instanceof Error && error.name === "TimeoutError") return "timed out";
        throw error;
      });
    expect.soft(status, "cancel?wait=0 should answer 204 while the tool step is still held").toBe(204);
    expect(existsSync(release)).toBe(false);
    const held = await call("GET", runPath);
    expect(held.status).toBe(200);
    expect(["pending", "running"]).toContain((await held.json()).status);
  } finally {
    await writeFile(release, "");
  }
  const joined = await call("GET", `${runPath}/join`);
  expect(joined.status).toBe(200);
  await joined.text();
  const settled = await call("GET", runPath);
  expect(settled.status).toBe(200);
  expect((await settled.json()).status).toBe("interrupted");
});

it("WB19-TRANSLATE-a single cancel's query: wait once as 1/0/true/false (decoded), action once; anything else is 422", () => {
  const outcome = (query: string) => {
    try { return fromLangGraphCancel(new URLSearchParams(query)); } catch (error) {
      if (error instanceof LangGraphRequestError && error.status === 422) return "422";
      throw error;
    }
  };
  // The query is decoded before it is read: an encoded name or value counts as itself.
  expect(outcome("wait=%31")).toBe("action=interrupt&wait=true");
  expect(outcome("w%61it=1")).toBe("action=interrupt&wait=true");
  expect(outcome("action=rollback&wait=0")).toBe("action=rollback&wait=false");
  expect(outcome("wait=false&action=interrupt")).toBe("action=interrupt&wait=false");
  for (const query of [
    "wait%3D1", "wait=", "wait", "wait=True", "wait=TRUE", "wait=FALSE", "wait=yes", "wait=2", "wait=+1", "wait=%201",
    "wait=1&wait=1", "wait=0&wait=1", "action=interrupt&action=interrupt", "action=ROLLBACK", "action=", "wait=1&foo=1"
  ]) expect.soft(outcome(query), query).toBe("422");
});

it("WB19-TRANSLATE-a bulk cancel accepts any wait and does not carry it", () => {
  for (const query of ["wait=maybe", "wait=1&wait=0", "wait=", "wait=True"]) {
    expect.soft(fromLangGraphCancelMany({ run_ids: ["r1"] }, new URLSearchParams(query)), query).toEqual({ runIds: ["r1"], action: "interrupt" });
  }
  expect(() => fromLangGraphCancelMany({ run_ids: ["r1"] }, new URLSearchParams("action=interrupt&action=interrupt"))).toThrow(LangGraphRequestError);
});

it("WB19-WIRE-wait=True is 422 with its reason; rollback with wait=0 answers 204 while held and deletes the run once it stops", { timeout: 45_000 }, async () => {
  const { call, started, release } = await gatedServer();
  const thread = await call("POST", "/threads", { thread_id: "wb19r" });
  expect(thread.status).toBe(200);
  await thread.text();
  let runPath: string;
  try {
    const run = await call("POST", "/threads/wb19r/runs", { assistant_id: "gated", input: { go: true } });
    expect(run.status).toBe(200);
    const { run_id: runId } = await run.json() as { run_id: string };
    runPath = `/threads/wb19r/runs/${runId}`;
    await expect.poll(() => existsSync(started), { timeout: 8_000, interval: 20 }).toBe(true);

    const refused = await call("POST", `${runPath}/cancel?wait=True`);
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({ detail: "wait must be given once, as true or false" });
    const untouched = await call("GET", runPath);
    expect(["pending", "running"]).toContain((await untouched.json()).status);

    const status = await call("POST", `${runPath}/cancel?wait=0&action=rollback`, undefined, AbortSignal.timeout(3_000))
      .then(async response => { await response.text(); return response.status; }, (error: unknown) => {
        if (error instanceof Error && error.name === "TimeoutError") return "timed out";
        throw error;
      });
    expect(status).toBe(204);
    expect(existsSync(release)).toBe(false);
    const held = await call("GET", runPath);
    expect(held.status).toBe(200);
    await held.text();
  } finally {
    await writeFile(release, "");
  }
  await expect.poll(async () => {
    const response = await call("GET", runPath);
    await response.text();
    return response.status;
  }, { timeout: 15_000, interval: 200 }).toBe(404);
});
