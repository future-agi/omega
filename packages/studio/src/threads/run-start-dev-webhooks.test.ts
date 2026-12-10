// omega dev's run webhooks at request time: a store opened with any-origin direct callbacks accepts a run naming any
// https webhook, queues its callback, refuses an endpoint id in words that fit, and settles a run when core's run
// records live outside the store file. Scripted (deterministic) function models; nothing is sent.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, InMemoryWorkflowRunStore, inputStep, outputStep, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore, type StudioRunEventsOptions } from "../store/dev-store.js";

const WEBHOOK = "https://hooks.example.com/omega/run-done";
const ENDPOINT = "whep_01M5FFQV9R5CY4TQKFE20S58XM";
const DEV = { environment: "development", revision: 1, directOrigins: ["*"] } satisfies StudioRunEventsOptions;
const DIRECT_ENDPOINT_ID_REFUSED = "This server sends a run's webhook straight to its https URL, so it cannot use a webhook endpoint id (whep_...), which only Future AGI resolves. Send the run again with an https webhook URL.";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-run-webhooks-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Entries of one workflow (input -> reply (agent) -> final), each under the workflow id it names. */
function project(dir: string): StudioProject {
  const model = functionModel({ id: "run-webhooks-scripted-deterministic", respond: async () => "done" });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const entry = (id: string, workflowId: string): StudioProjectEntry => {
    const definition = defineWorkflow({
      id: workflowId, name: "Flow",
      steps: [inputStep("input"), agentStep("reply", agent({ id: "replier", name: "Replier", model: model.id, instructions: "Reply.", memory: false })),
        outputStep("final")]
    });
    const workflow: AgentWorkflow = definition.workflow;
    return {
      id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
    };
  };
  return {
    name: "run-webhooks-unit", root: dir, source: "manifest", secretValues: [],
    entries: [entry("flow", "flow")]
  };
}

async function start(dir: string, runEvents?: StudioRunEventsOptions, runs?: InMemoryWorkflowRunStore) {
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), ...(runs === undefined ? {} : { runs }), ...(runEvents === undefined ? {} : { runEvents }) });
  const server = await startStudioServer({ project: project(dir), devStore });
  const stop = async () => { await server.close(); devStore.close(); };
  cleanups.push(stop);
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), devStore, stop };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string, ms = 5_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value).slice(0, 300)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}



describe("omega dev's run webhooks (a store with any-origin direct callbacks)", () => {
  it("a store with any-origin direct callbacks accepts a run naming any https webhook and queues one callback for it", async () => {
    const { client, devStore } = await start(workspace(), DEV);
    const named = await client.run({ entry: "flow", input: "hi", webhook: WEBHOOK });
    expect(named.status).toBe("succeeded");
    expect(named.policy).toMatchObject({ webhook: true });
    const rows = devStore.notices.forRun(named.id);
    expect(rows).toHaveLength(1);
    const body = JSON.parse(rows[0]!.body) as { protocol: string; run: { webhook: string } };
    expect(body.protocol).toBe("omega-run-callback/v1");
    expect(body.run.webhook).toBe(WEBHOOK);
    const plain = await client.run({ entry: "flow", input: "hi" });
    expect(devStore.notices.forRun(plain.id)).toHaveLength(0);
  }, 30_000);

  it("refuses a webhook endpoint id with a sentence that says to send an https URL", async () => {
    const { client } = await start(workspace(), DEV);
    const refused = await refusal(client.run({ entry: "flow", input: "hi", webhook: ENDPOINT }));
    expect([refused.status, refused.code, refused.message]).toEqual([400, "webhook_unavailable", DIRECT_ENDPOINT_ID_REFUSED]);
  }, 30_000);

  it("settles a run naming a webhook when core run records live outside the store file, with output null", async () => {
    const { client, devStore } = await start(workspace(), DEV, new InMemoryWorkflowRunStore());
    const named = await client.run({ entry: "flow", input: "hi", webhook: WEBHOOK });
    expect(named.status).toBe("succeeded");
    const rows = devStore.notices.forRun(named.id);
    expect(rows).toHaveLength(1);
    expect((JSON.parse(rows[0]!.body) as { run: { output: unknown } }).run.output).toBeNull();
  }, 30_000);
});
