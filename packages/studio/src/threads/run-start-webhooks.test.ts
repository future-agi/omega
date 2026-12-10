// Run webhooks at request time, through the real /studio/v1 routes, in process, on a file-backed dev store opened with
// run events or without them. Scripted (deterministic) function models.
//
// A run that names a webhook or a context is refused before anything starts when its workflow id is not one a run
// notice can carry, so no run is accepted whose every notice the run events route would refuse. A rerun that carries
// its run's webhook to a store without run events is refused with a sentence of its own. A run with no policy row of
// its own (a replay from a checkpoint) still shows its notices on its view.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioEntryRunRequest, type StudioRunView } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore, type StudioRunEventsOptions } from "../store/dev-store.js";

const WEBHOOK = "https://hooks.example.com/omega/run-done";
const ENDPOINT = "whep_01M5FFQV9R5CY4TQKFE20S58XM";
const CONTEXT = { ticket: "T-1042", note: "context-value-never-shown" };
const RUN_EVENTS: StudioRunEventsOptions = { environment: "production", revision: 3 };
/** 201 characters, each one a run notice accepts: one too many. */
const LONG_ID = `flow-${"x".repeat(196)}`;
const GENERAL_REFUSAL = "Run webhooks are not available on this deployment. They are delivered by Future AGI: deploy this agent on Future AGI to use them, or send the run again with \"webhook\": null.";
const WORKFLOW_ID_REFUSAL = "This run cannot send its webhook because its workflow id is not 1 to 200 letters, digits or the characters _ . : -, as run events require; rename the workflow, or send the run again with \"webhook\": null and without webhookContext.";
const RERUN_REFUSAL = "Run events are not available on this deployment, so this rerun cannot send its webhook. Send it again with \"webhook\": null.";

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
    entries: [entry("flow", "flow"), entry("dotted", "support:triage.v2"), entry("slashed", "support/triage"), entry("long", LONG_ID)]
  };
}

async function start(dir: string, runEvents?: StudioRunEventsOptions) {
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), ...(runEvents === undefined ? {} : { runEvents }) });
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

/** What a refusal shows its caller: never the webhook or its context. */
const shown = (error: StudioClientError) => `${error.message} ${JSON.stringify(error.details ?? {})}`;

describe("a run that names a webhook, on a server that sends run events", () => {
  it("is refused at request time when its workflow id is not one a run notice carries, on its own or on a thread, and starts nothing", async () => {
    const { client } = await start(workspace(), RUN_EVENTS);
    const thread = await client.createThread({ entryId: "slashed" });
    const before = (await client.listRuns()).runs.length;
    const asks: ReadonlyArray<Pick<StudioEntryRunRequest, "webhook" | "webhookContext">> = [
      { webhook: WEBHOOK }, { webhook: ENDPOINT, webhookContext: CONTEXT }, { webhookContext: CONTEXT }
    ];
    for (const entry of ["slashed", "long"]) {
      for (const named of asks) {
        const refused = await refusal(client.run({ entry, input: "hi", ...named }));
        expect([refused.status, refused.code, refused.message]).toEqual([400, "webhook_unavailable", WORKFLOW_ID_REFUSAL]);
        expect(shown(refused)).not.toContain("hooks.example.com");
        expect(shown(refused)).not.toContain(CONTEXT.note);
      }
    }
    const onThread = await refusal(client.runOnThread(thread.id, { input: "hi", webhook: WEBHOOK }));
    expect([onThread.status, onThread.code, onThread.message]).toEqual([400, "webhook_unavailable", WORKFLOW_ID_REFUSAL]);
    expect((await client.listRuns()).runs.length).toBe(before);
  }, 30_000);

  it("is accepted when its workflow id is one a run notice carries (letters, digits, _ . : -), and a run with no webhook is never refused for its id", async () => {
    const { client, devStore } = await start(workspace(), RUN_EVENTS);
    const named = await client.run({ entry: "dotted", input: "hi", webhook: WEBHOOK });
    expect(named.status).toBe("succeeded");
    expect(named.policy).toMatchObject({ webhook: true });
    const [notice] = devStore.notices.forRun(named.id);
    expect(JSON.parse(notice!.body).run).toMatchObject({ workflow_id: "support:triage.v2", webhook: WEBHOOK });
    const plain = await client.run({ entry: "long", input: "hi" });
    expect(typeof plain.id).toBe("string");
    expect(plain.policy).not.toHaveProperty("webhook");
  }, 30_000);

  it("on a server with no run events, the refusal says so first, whatever the workflow id", async () => {
    const { client } = await start(workspace());
    const refused = await refusal(client.run({ entry: "slashed", input: "hi", webhook: WEBHOOK }));
    expect([refused.status, refused.code, refused.message]).toEqual([400, "webhook_unavailable", GENERAL_REFUSAL]);
  }, 30_000);

  it("follows its refusal's own remedy: sent again with \"webhook\": null and without webhookContext, the run is accepted", async () => {
    const { client } = await start(workspace(), RUN_EVENTS);
    // "webhook": null with a context still names something to deliver, so the context has to go too.
    const withContext = await refusal(client.run({ entry: "slashed", input: "hi", webhook: null, webhookContext: CONTEXT }));
    expect([withContext.status, withContext.code, withContext.message]).toEqual([400, "webhook_unavailable", WORKFLOW_ID_REFUSAL]);
    expect(shown(withContext)).not.toContain(CONTEXT.note);
    const again = await client.run({ entry: "slashed", input: "hi", webhook: null });
    expect(again.status).toBe("succeeded");
    expect(again.policy ?? {}).not.toHaveProperty("webhook");
  }, 30_000);
});

describe("a rerun of a run whose workflow id a notice cannot carry, on a server that sends run events", () => {
  it("is refused with the workflow-id sentence and follows its remedy: with \"webhook\": null it is accepted, with no webhook", async () => {
    const { client, devStore } = await start(workspace(), RUN_EVENTS);
    // A run kept from before the workflow-id check: it names a webhook, and its workflow id is not one a notice carries.
    const original = await client.run({ entry: "slashed", input: "hi" });
    devStore.policies.setWebhook(original.id, { webhook: WEBHOOK, webhookContext: CONTEXT });
    const before = (await client.listRuns()).runs.length;
    const refused = await refusal(client.rerun(original.id));
    expect([refused.status, refused.code, refused.message]).toEqual([400, "webhook_unavailable", WORKFLOW_ID_REFUSAL]);
    expect(shown(refused)).not.toContain("hooks.example.com");
    expect(shown(refused)).not.toContain(CONTEXT.note);
    expect((await client.listRuns()).runs.length).toBe(before);
    const none = await client.send<StudioRunView>("POST", `/studio/v1/runs/${encodeURIComponent(original.id)}/rerun`, { webhook: null });
    expect(none.status).toBe("succeeded");
    expect(none.policy).toMatchObject({ rerunOf: original.id });
    expect(none.policy).not.toHaveProperty("webhook");
    expect(devStore.policies.webhookOf(none.id)).toBeUndefined();
  }, 30_000);
});

describe("a rerun of a run that names a webhook", () => {
  it("on a store reopened without run events, is refused with the rerun's own sentence; with webhook null it runs", async () => {
    const dir = workspace();
    const first = await start(dir, RUN_EVENTS);
    const byAddress = await first.client.run({ entry: "flow", input: "hi", webhook: WEBHOOK, webhookContext: CONTEXT });
    const byId = await first.client.run({ entry: "flow", input: "hi", webhook: ENDPOINT });
    expect([byAddress.status, byId.status]).toEqual(["succeeded", "succeeded"]);
    await first.stop();
    const second = await start(dir);
    const before = (await second.client.listRuns()).runs.length;
    for (const original of [byAddress, byId]) {
      const refused = await refusal(second.client.rerun(original.id));
      expect([refused.status, refused.code, refused.message]).toEqual([400, "webhook_unavailable", RERUN_REFUSAL]);
      expect(shown(refused)).not.toContain("hooks.example.com");
      expect(shown(refused)).not.toContain(ENDPOINT);
      expect(shown(refused)).not.toContain(CONTEXT.note);
    }
    expect((await second.client.listRuns()).runs.length).toBe(before);
    const none = await second.client.send<StudioRunView>("POST", `/studio/v1/runs/${encodeURIComponent(byAddress.id)}/rerun`, { webhook: null });
    expect(none.status).toBe("succeeded");
    expect(none.policy).toMatchObject({ rerunOf: byAddress.id });
    expect(none.policy).not.toHaveProperty("webhook");
  }, 60_000);
});

describe("a replay from a checkpoint (a run with no policy row of its own), on a server that sends run events", () => {
  it("shows its notice on its view, as a run started from an entry does", async () => {
    const { client } = await start(workspace(), RUN_EVENTS);
    const thread = await client.createThread({ entryId: "flow" });
    const parent = await client.runOnThread(thread.id, { input: "hi" });
    expect(parent.status).toBe("succeeded");
    const afterReply = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("reply"))!;
    const replay = await client.fork(parent.id, { checkpointId: afterReply.id });
    expect(replay.run.status).toBe("succeeded");
    const parentView = await until(() => client.getRun(parent.id), (run) => (run.policy?.runEvents?.length ?? 0) > 0, "the parent's notice");
    expect(parentView.policy?.runEvents).toMatchObject([{ attempt: 1, event: "run.completed", state: "pending" }]);
    const replayView = await until(() => client.getRun(replay.run.id), (run) => (run.policy?.runEvents?.length ?? 0) > 0, "the replay's notice");
    expect(replayView.policy?.runEvents).toMatchObject([{ attempt: 1, event: "run.completed", state: "pending" }]);
    expect(replayView.policy).not.toHaveProperty("webhook");
  }, 30_000);
});
