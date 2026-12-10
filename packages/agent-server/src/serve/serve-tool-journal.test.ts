// `omega serve` gives every hosted run a durable tool journal in its run store. Real worker + front server + a fixture
// project (fixtures/tool-journal-fixture) whose tools append one line to `effects.log` in the test's scratch directory,
// so the tests count real effects. No model, Docker or external service: the model is a scripted provider.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer, withoutServerToken, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const PROJECT = fileURLToPath(new URL("../../fixtures/tool-journal-fixture", import.meta.url));
const REQUIRED_FOR_WORKFLOW = "a tool journal is required for workflows with tool nodes on this host";
const handles: AgentServerHandle[] = [];
const dirs: string[] = [];

afterEach(async () => {
  try {
    await Promise.all(handles.splice(0).map((handle) => handle.close()));
  } finally {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  }
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-serve-tool-journal-"));
  dirs.push(dir);
  return dir;
}

interface Booted { readonly handle: AgentServerHandle; readonly client: StudioClient; readonly token: string }

/** One server on `dir`'s run store. `deployed` stamps it as a deployment, which is what makes the journal required. */
async function boot(dir: string, deployed: boolean, token = mintServeToken()): Promise<Booted> {
  const env: NodeJS.ProcessEnv = { ...withoutServerToken(process.env), TJ_DIR: dir };
  if (deployed) { env.OMEGA_DEPLOY_NAME = "tool-journal"; env.OMEGA_DEPLOY_REVISION = "1"; }
  const handle = await startAgentServer({ projectPath: PROJECT, host: "127.0.0.1", port: 0, token, storePath: path.join(dir, "runs.sqlite"), env });
  handles.push(handle);
  return { handle, client: new StudioClient({ baseUrl: handle.url, token }), token };
}

async function effects(dir: string): Promise<string[]> {
  return (await readFile(path.join(dir, "effects.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what: string, ready: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  for (let waited = 0; waited < timeoutMs; waited += 50) {
    if (await ready()) return;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

describe("omega serve tool journal", { timeout: 120_000 }, () => {
  it("R1 a hosted resume replays a succeeded tool node and does not run the tool again", async () => {
    const dir = await scratch();
    const first = await boot(dir, true);
    const started = await first.client.run({ entry: "charge-hold", input: "pay" }, { background: true });
    await until("the charge", async () => (await effects(dir)).length === 1);
    // Let the tool node's journal record settle, then kill the worker with the charge done and its superstep not checkpointed.
    await sleep(700);
    process.kill(first.handle.worker.info().pid!, "SIGKILL");
    await until("an interrupted run", async () => (await first.client.getRun(started.id)).status === "interrupted");
    await until("a new worker", async () => first.handle.worker.info().state === "ready" && first.handle.worker.info().pid !== null);
    const continued = await first.client.continueRun(started.id);
    expect(continued.status, JSON.stringify(continued.steps?.map((step) => [step.nodeId, step.status, step.error]))).toBe("succeeded");
    expect(await effects(dir)).toEqual(["charge"]);
  });

  it("R2 a deployed project with journal: false and a tool-node graph is refused at start, before any node runs", async () => {
    const dir = await scratch();
    const { client } = await boot(dir, true);
    await expect(client.run({ entry: "charge-no-journal", input: "pay" })).rejects.toThrow(REQUIRED_FOR_WORKFLOW);
    expect(await effects(dir)).toEqual([]);
  });

  it("R3 a tool-less workflow still runs on a deployment", async () => {
    const dir = await scratch();
    const { client } = await boot(dir, true);
    const run = await client.run({ entry: "plain", input: "hello" });
    expect(run.status).toBe("succeeded");
  });

  it("R4 omega dev and serve without a deployment do not require a journal", async () => {
    const dir = await scratch();
    const { client } = await boot(dir, false);
    const run = await client.run({ entry: "charge-no-journal", input: "pay" });
    expect(run.status).toBe("succeeded");
    expect(await effects(dir)).toEqual(["charge"]);
  });

  describe("R6 two separate hosted runs in one session each run a non-idempotent tool once", () => {
    for (const entry of ["pay-agent", "pay-agent-app"]) {
      it(`${entry}: two runs with the same session and arguments are two effects`, async () => {
        const dir = await scratch();
        const { client } = await boot(dir, true);
        const one = await client.run({ entry, input: "pay", sessionId: "same-session" });
        const two = await client.run({ entry, input: "pay", sessionId: "same-session" });
        expect(one.status).toBe("succeeded");
        expect(two.status).toBe("succeeded");
        expect(one.id).not.toBe(two.id);
        expect(await effects(dir)).toEqual(["charge", "charge"]);
      });
    }
  });

  describe("R7 two agent nodes in one hosted run each run a non-idempotent tool once", () => {
    for (const entry of ["pay-twice", "pay-twice-app"]) {
      it(`${entry}: two agent nodes making the same call with the same arguments and no history are two effects`, async () => {
        const dir = await scratch();
        const { client } = await boot(dir, true);
        const run = await client.run({ entry, input: "pay" });
        expect(run.status, JSON.stringify(run.steps?.map((step) => [step.nodeId, step.status, step.error]))).toBe("succeeded");
        expect(await effects(dir)).toEqual(["charge", "charge"]);
      });
    }
  });

  it("R5 health reports each entry's tool journal source without values", async () => {
    const dir = await scratch();
    const { handle, token } = await boot(dir, true);
    const body = await (await fetch(`${handle.url}/health`, { headers: { authorization: `Bearer ${token}` } })).json() as Record<string, unknown>;
    const sources = (body.tool_journal as { entries: Array<{ id: string; source: string }> }).entries;
    expect(body.tool_journal).toMatchObject({ required: true });
    expect(Object.fromEntries(sources.map((entry) => [entry.id, entry.source]))).toEqual({
      "charge-hold": "default", "charge-no-journal": "none", "charge-explicit": "explicit",
      "pay-agent": "default", "pay-agent-app": "default", "pay-twice": "default", "pay-twice-app": "default", plain: "default"
    });
    expect(Object.keys((body.tool_journal as object)).sort()).toEqual(["entries", "required"]);
    for (const entry of sources) expect(Object.keys(entry).sort()).toEqual(["id", "source"]);
    const text = JSON.stringify(body);
    for (const leak of [dir, "runs.sqlite", "run-", "workflow-", "runtime"]) expect(text).not.toContain(leak);
    const anonymous = await (await fetch(`${handle.url}/health`)).json() as Record<string, unknown>;
    expect(anonymous).not.toHaveProperty("tool_journal");
  });
});
