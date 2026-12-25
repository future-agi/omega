// A run's subagent model (`subagentModelPolicy` and `subagentModelId` on a run request): the server checks it against
// the entry's configured models before a run exists (the same refusals as the per-run `model`), freezes it in
// `metadata.studioSubagentModel`, the worker hands it to every agent run of the attempt, and an agent exposed as a tool
// (createAgentTool) then runs on the chosen model. The run view shows it; a rerun and a resume keep it. In-process
// function models only: no provider is ever called over the network.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, StudioProtocolError, type StudioRunView } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { studioResumeInput } from "../resume-input.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const PARENT = "subagent-parent";
const HELPER = "subagent-helper";
const FAST = "subagent-fast";
const DEEP = "subagent-deep";
const MODELS = [PARENT, HELPER, FAST, DEEP] as const;
const LEAD_INSTRUCTIONS = "LEAD: ask the helper with ask_helper, then report what it said.";
const HELPER_INSTRUCTIONS = "HELPER: answer in one line.";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Content = core.ModelRequest["messages"][number]["content"];
const textOf = (content: Content) => typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join("");

/** The lead asks its helper once, then reports; the helper says which model it ran on. Every call is recorded. */
function models(calls: string[], parentError?: string) {
  return MODELS.map((id) => functionModel({
    id, stream: true,
    respond: (request) => {
      const system = request.messages.find((message) => message.role === "system");
      if (system !== undefined && textOf(system.content).startsWith("HELPER")) {
        calls.push(`helper@${id}`);
        return { content: `helper on ${id}` };
      }
      calls.push(`lead@${id}`);
      if (parentError !== undefined) throw new Error(parentError);
      const answered = request.messages.find((message) => message.role === "tool");
      if (answered !== undefined) return { content: `lead heard ${textOf(answered.content)}` };
      return { content: "", toolCalls: [{ id: `call-helper-${calls.length}`, name: "ask_helper", arguments: { question: "which model?" } }] };
    }
  }));
}

/** A temporary project: `lead` (an agent entry whose agent has a helper exposed as a tool) and `duo` (a team of both). */
async function serve({ omitChildModel, parentError }: { omitChildModel?: string; parentError?: string } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-subagent-model-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "lead.mjs"), "export {};\n");
  await writeFile(path.join(dir, "duo.mjs"), "export {};\n");
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [
      { id: "lead", kind: "agent", module: "./lead.mjs", export: "lead" },
      { id: "duo", kind: "team", module: "./duo.mjs", export: "duo" }
    ]
  }));
  const calls: string[] = [];
  const providers = models(calls, parentError);
  const helper = core.agent({ id: "helper", name: "Helper", model: HELPER, instructions: HELPER_INSTRUCTIONS, memory: false, tools: [] });
  const askHelper = core.createAgentTool({
    name: "ask_helper", description: "Ask the helper.", agent: helper,
    options: { providers: providers.filter(({ id }) => id !== omitChildModel), autoTracing: false },
    inputSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
    mapInput: (input) => String(input.question),
    selectOutput: (output) => String(output.content)
  });
  const lead = core.agent({ id: "lead", name: "Lead", model: PARENT, instructions: LEAD_INSTRUCTIONS, memory: false, tools: [askHelper] });
  const leadApp = core.createOmega({ providers, agents: [lead], trace: new core.InMemoryTraceSink() });
  const duoLead = core.agent({ id: "duo-lead", name: "Duo lead", model: PARENT, instructions: LEAD_INSTRUCTIONS, memory: false, tools: [askHelper] });
  const duoHelper = core.agent({ id: "duo-helper", name: "Duo helper", model: HELPER, instructions: HELPER_INSTRUCTIONS, memory: false, tools: [] });
  const duo = core.defineTeam({ id: "duo", name: "Duo", agents: [duoLead, duoHelper] });
  const duoApp = core.createOmega({ providers, trace: new core.InMemoryTraceSink() });
  const modules: Record<string, Record<string, unknown>> = { "lead.mjs": { lead, app: leadApp }, "duo.mjs": { duo, app: duoApp } };
  const { project } = await loadStudioProject(discoverStudioProject(dir), {
    importModule: async (url) => modules[path.basename(new URL(url).pathname)]!
  });
  for (const entry of project.entries) expect(entry.loadError, `entry ${entry.id} must load`).toBeUndefined();
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const token = "studio_subagent_model_test_0000000000000000";
  const server = await startStudioServer({ project, devStore: store, token });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token }), store, calls, leadApp, dir, url: server.url, token };
}

type Refused = { refused: { status?: number; code?: string; message: string; details?: unknown } };

/** The answer, or the refusal's status, code, message and details: an assertion then says which it was. */
async function outcome<T>(promise: Promise<T>): Promise<T | Refused> {
  return promise.then((value) => value, (error: { status?: number; code?: string; message: string; details?: unknown }) => ({
    refused: { status: error.status, code: error.code, message: error.message, details: error.details }
  }));
}

async function refusal(promise: Promise<unknown>) {
  const error: unknown = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

const idOf = (run: unknown) => (run as { id: string }).id;

describe("Studio run subagent model", { timeout: 30_000 }, () => {
  it("without the new fields the helper runs on its own model and nothing is recorded", async () => {
    const { api, store, calls } = await serve();
    const run = await outcome(api.run({ entry: "lead", input: "hello" }));
    expect(run).toMatchObject({ status: "succeeded", output: expect.stringContaining(`helper on ${HELPER}`) });
    expect(calls).toEqual([`lead@${PARENT}`, `helper@${HELPER}`, `lead@${PARENT}`]);
    expect(Object.hasOwn(run as object, "subagentModel")).toBe(false);
    expect(Object.hasOwn(await api.getRun(idOf(run)), "subagentModel")).toBe(false);
    expect(Object.hasOwn(store.index.get(idOf(run))?.input.metadata ?? {}, "studioSubagentModel")).toBe(false);
  });

  it("fixed with a subagentModelId runs the subagent on that model and the run view shows subagentModel", async () => {
    const { api, store, calls } = await serve();
    const request = { entry: "lead", input: "hello", subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST };
    const run = await outcome(api.run(request as never));
    const selection = { policy: { mode: "fixed" }, requested: FAST, effective: FAST };
    expect(run).toMatchObject({ status: "succeeded", output: expect.stringContaining(`helper on ${FAST}`), subagentModel: selection });
    expect(calls).toEqual([`lead@${PARENT}`, `helper@${FAST}`, `lead@${PARENT}`]);
    expect(await api.getRun(idOf(run))).toMatchObject({ subagentModel: selection });
    expect(store.index.get(idOf(run))?.input.metadata?.studioSubagentModel).toEqual(selection);
  });

  it("a subagentModelId without a policy is fixed", async () => {
    const { api, calls } = await serve();
    const run = await outcome(api.run({ entry: "lead", input: "hello", subagentModelId: DEEP } as never));
    expect(run).toMatchObject({ status: "succeeded", subagentModel: { policy: { mode: "fixed" }, requested: DEEP, effective: DEEP } });
    expect(calls).toContain(`helper@${DEEP}`);
  });

  it("inherit runs the subagent on the run's own model, also when the run chose one", async () => {
    const { api, calls } = await serve();
    const plain = await outcome(api.run({ entry: "lead", input: "hello", subagentModelPolicy: { mode: "inherit" } } as never));
    expect(plain).toMatchObject({ status: "succeeded", subagentModel: { policy: { mode: "inherit" }, effective: PARENT } });
    expect(Object.hasOwn((plain as { subagentModel?: object }).subagentModel ?? {}, "requested")).toBe(false);
    expect(calls).toEqual([`lead@${PARENT}`, `helper@${PARENT}`, `lead@${PARENT}`]);
    calls.length = 0;
    const chosen = await outcome(api.run({ entry: "lead", input: "hello", model: DEEP, subagentModelPolicy: { mode: "inherit" } } as never));
    expect(chosen).toMatchObject({ status: "succeeded", model: { requested: DEEP, effective: DEEP, source: "run" },
      subagentModel: { policy: { mode: "inherit" }, effective: DEEP } });
    expect(calls).toEqual([`lead@${DEEP}`, `helper@${DEEP}`, `lead@${DEEP}`]);
  });

  it("allowed-list runs the subagent on a listed id, or on the parent's model when it is listed", async () => {
    const { api, calls } = await serve();
    const policy = { mode: "allowed-list", modelIds: [PARENT, FAST] };
    const listed = await outcome(api.run({ entry: "lead", input: "hello", subagentModelPolicy: policy, subagentModelId: FAST } as never));
    expect(listed).toMatchObject({ status: "succeeded", subagentModel: { policy, requested: FAST, effective: FAST } });
    expect(calls).toEqual([`lead@${PARENT}`, `helper@${FAST}`, `lead@${PARENT}`]);
    calls.length = 0;
    const parent = await outcome(api.run({ entry: "lead", input: "hello", subagentModelPolicy: policy } as never));
    expect(parent).toMatchObject({ status: "succeeded", subagentModel: { policy, effective: PARENT } });
    expect(calls).toEqual([`lead@${PARENT}`, `helper@${PARENT}`, `lead@${PARENT}`]);
  });

  it("allowed-list refuses a model it does not list with 422 subagent_model_not_allowed before creating a run", async () => {
    const { api, calls } = await serve();
    const policy = { mode: "allowed-list", modelIds: [FAST] };
    const named = await refusal(api.run({ entry: "lead", input: "hello", subagentModelPolicy: policy, subagentModelId: DEEP } as never));
    expect([named.status, named.code, named.details]).toEqual([422, "subagent_model_not_allowed",
      expect.objectContaining({ field: "subagentModelId", model: DEEP, allowedModelIds: [FAST] })]);
    const inherited = await refusal(api.run({ entry: "lead", input: "hello", subagentModelPolicy: policy } as never));
    expect([inherited.status, inherited.code, inherited.details]).toEqual([422, "subagent_model_not_allowed",
      expect.objectContaining({ field: "subagentModelId", model: PARENT, allowedModelIds: [FAST] })]);
    expect((await api.listRuns()).runs).toHaveLength(0);
    expect(calls).toEqual([]);
  });

  it("POST /studio/v1/runs names the unknown subagentModelId before creating or queueing a run", async () => {
    const { api, calls, leadApp } = await serve();
    const id = "missing:model";
    const hint = `Choose a configured model: echo, ${PARENT}, ${HELPER}, ${FAST}, ${DEEP}.`;
    const perRun = await refusal(api.run({ entry: "lead", input: "hello", model: id, afterSeconds: 3600 }));
    const error = await refusal(api.run({ entry: "lead", input: "hello", subagentModelPolicy: { mode: "fixed" },
      subagentModelId: id, afterSeconds: 3600 }));
    expect(perRun).toMatchObject({ status: 400, code: "model_unknown", details: { field: "model", model: id } });
    expect(perRun.message).toBe(`Unknown model "${id}". ${hint}`);
    expect((await api.listRuns()).runs).toHaveLength(0);
    expect(calls).toEqual([]);
    expect(error).toMatchObject({ status: 400, code: "model_unknown", details: { field: "subagentModelId", model: id } });
    await expect(leadApp.run("lead", "hello", { subagentModelId: id })).rejects.toHaveProperty("message", error.message);
    expect(error.message).toBe(`Unknown subagentModelId "${id}". ${hint}`);
  });

  it("keeps a run started by the documented curl command using the Studio origin", async () => {
    const { api, dir, url, token } = await serve();
    await mkdir(path.join(dir, ".omega"), { recursive: true });
    const tokenFile = ".omega/studio.key";
    await writeFile(path.join(dir, tokenFile), token);
    const guide = await readFile(new URL("../../../../docs/public-docs/components/subagent-model.md", import.meta.url), "utf8");
    const walkthrough = guide.split("#### Start Studio and post a fixed choice\n")[1]?.split("\n#### ")[0];
    const request = walkthrough?.match(/^```bash\n([\s\S]*?)\n```$/m)?.[1]?.split("\njq ")[0];
    if (request === undefined) throw new Error("The documented fixed-choice request is missing.");
    // Run the documented helper and POST; inspect the saved response directly instead of using jq.
    const named = "openai:gpt-6-luna"; // the model in the request on the page
    if (!request.includes(named)) throw new Error(`The documented request no longer names ${named}: put the model of the page here.`);
    const command = `${request.replace(named, FAST)} --write-out '%{http_code}'`;
    const { stdout } = await promisify(execFile)("bash", ["-ec", command], {
      cwd: dir, env: { ...process.env, ORIGIN: url, TOKEN_FILE: tokenFile }, timeout: 15_000
    });
    expect(stdout).toBe("200");
    const run = JSON.parse(await readFile(path.join(dir, ".omega", "fixed.run.json"), "utf8")) as StudioRunView;
    expect(run).toMatchObject({ status: "succeeded", threadId: expect.any(String),
      subagentModel: { effective: FAST } });
    expect(await api.getRun(run.id)).toMatchObject({ status: "succeeded", threadId: run.threadId });
  });

  it("records a promoted child provider refusal in the failed agent step read by Graph", async () => {
    const { api, calls } = await serve({ omitChildModel: FAST });
    const run = await api.run({ entry: "lead", input: "hello", subagentModelId: FAST, onCompletion: "keep" });
    expect(run.status).toBe("refused");
    expect(run.runRecord).toMatchObject({ status: "refused", statusReason: "RUN_SETUP_REFUSED", refusal: { kind: "setup", code: "RUN_SETUP_REFUSED" } });
    const view = await api.getRun(run.id);
    expect(view.subagentModel?.effective).toBe(FAST);
    expect(view.steps).toContainEqual(expect.objectContaining({ kind: "agent", status: "failed",
      error: expect.stringContaining("The agent tool's child run has no provider for this subagent model"),
      metadata: expect.objectContaining({ subagentModelFailure: { model: FAST, registration: "tool-providers" } }) }));
    expect(calls).toEqual([`lead@${PARENT}`]);
  });

  it("records the child provider refusal on a team inherit run without a run-wide effective model", async () => {
    const { api } = await serve({ omitChildModel: PARENT });
    const run = await api.run({ entry: "duo", input: "hello", subagentModelPolicy: { mode: "inherit" }, onCompletion: "keep" });
    expect(run.status).toBe("refused");
    expect(run.runRecord).toMatchObject({ status: "refused", statusReason: "RUN_SETUP_REFUSED", refusal: { kind: "setup", code: "RUN_SETUP_REFUSED" } });
    const view = await api.getRun(run.id);
    expect(view.subagentModel).toEqual({ policy: { mode: "inherit" } });
    expect(view.steps).toContainEqual(expect.objectContaining({ kind: "agent", status: "failed",
      metadata: expect.objectContaining({ subagentModelFailure: { model: PARENT, registration: "tool-providers" } }) }));
  });

  it("does not mark a parent model error that quotes the child provider refusal", async () => {
    const parentError = `Parent model failed; see diagnostic example: Unknown model "${FAST}". The agent tool's child run has no provider for this subagent model: createAgentTool options.providers do not register "${FAST}"; registering it only on the parent app is not enough.`;
    const { api, calls } = await serve({ parentError });
    const run = await api.run({ entry: "lead", input: "hello", subagentModelId: FAST, onCompletion: "keep" });
    expect(run.status).toBe("failed");
    const view = await api.getRun(run.id);
    const failedStep = view.steps.find((step) => step.status === "failed");
    expect(failedStep?.error).toContain(parentError);
    expect(failedStep?.metadata?.subagentModelFailure).toBeUndefined();
    expect(calls).toEqual([`lead@${PARENT}`]);
  });

  it("an unavailable subagentModelId answers 422 model_unavailable as the per-run model does, before creating a run", async () => {
    const { api, calls } = await serve();
    const configured = core.configuredModels;
    vi.spyOn(core, "configuredModels").mockImplementation((registry) => configured(registry).map((model) =>
      model.id === FAST ? { ...model, available: false, reason: "provider_unavailable" as const } : model));
    const thread = await api.createThread({ entryId: "lead" });
    const perRun = await refusal(api.runOnThread(thread.id, { input: "hello", model: FAST }));
    const error = await refusal(api.runOnThread(thread.id, { input: "hello", subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST } as never));
    expect([error.status, error.code, error.details]).toEqual([422, "model_unavailable",
      expect.objectContaining({ field: "subagentModelId", model: FAST, reason: "provider_unavailable" })]);
    expect([error.status, error.code, error.message]).toEqual([perRun.status, perRun.code, perRun.message]);
    expect(error.details).toEqual({ ...(perRun.details as object), field: "subagentModelId" });
    expect((await api.getThread(thread.id)).runCount).toBe(0);
    expect(calls).toEqual([]);
  });

  it("an allowed-list id that is listed but unknown is refused as model_unknown", async () => {
    const { api } = await serve();
    const policy = { mode: "allowed-list", modelIds: ["missing:model"] };
    const error = await refusal(api.run({ entry: "lead", input: "hello", subagentModelPolicy: policy, subagentModelId: "missing:model" } as never));
    expect([error.status, error.code, error.details]).toEqual([400, "model_unknown", expect.objectContaining({ field: "subagentModelId", model: "missing:model" })]);
    expect((await api.listRuns()).runs).toHaveLength(0);
  });

  it("a malformed policy or id is subagent_model_invalid 400 on its field", async () => {
    const { api } = await serve();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ subagentModelPolicy: { mode: "fixed" } }, "subagentModelId"],
      [{ subagentModelPolicy: { mode: "inherit" }, subagentModelId: FAST }, "subagentModelId"],
      [{ subagentModelPolicy: { mode: "sometimes" } }, "subagentModelPolicy"],
      [{ subagentModelPolicy: { mode: "allowed-list", modelIds: [] } }, "subagentModelPolicy"],
      [{ subagentModelId: "two words" }, "subagentModelId"]
    ];
    for (const [fields, field] of cases) {
      const error = await refusal(api.run({ entry: "lead", input: "hello", ...fields } as never));
      expect([error.status, error.code, (error.details as { field?: string } | undefined)?.field], JSON.stringify(fields)).toEqual([400, "subagent_model_invalid", field]);
    }
    expect((await api.listRuns()).runs).toHaveLength(0);
  });

  it("client metadata cannot forge the server's subagent model", async () => {
    const { api } = await serve();
    const forged = { studioSubagentModel: { policy: { mode: "fixed" }, requested: FAST, effective: FAST } };
    const error = await refusal(api.run({ entry: "lead", input: "hello", metadata: forged }));
    expect([error.status, error.code, error.details]).toEqual([400, "invalid_run", expect.objectContaining({ field: "metadata.studioSubagentModel", reserved: true })]);
    expect((await api.listRuns()).runs).toHaveLength(0);
  });

  it("the per-run model alone behaves as before: source run, helper on its own model, no subagentModel", async () => {
    const { api, store, calls } = await serve();
    const run = await outcome(api.run({ entry: "lead", input: "hello", model: FAST }));
    expect(run).toMatchObject({ status: "succeeded", model: { requested: FAST, effective: FAST, source: "run" } });
    expect(calls).toEqual([`lead@${FAST}`, `helper@${HELPER}`, `lead@${FAST}`]);
    expect(Object.hasOwn(run as object, "subagentModel")).toBe(false);
    expect(Object.hasOwn(store.index.get(idOf(run))?.input.metadata ?? {}, "studioSubagentModel")).toBe(false);
  });

  it("a queued run shows its frozen subagent model at once", async () => {
    const { api, store } = await serve();
    const request = { entry: "lead", input: "hello", subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST, afterSeconds: 3600 };
    const run = await outcome(api.run(request as never, { background: true }));
    expect(run).toMatchObject({ status: "queued", subagentModel: { policy: { mode: "fixed" }, requested: FAST, effective: FAST } });
    expect(store.index.get(idOf(run))?.input.metadata?.studioSubagentModel).toMatchObject({ effective: FAST });
  });

  it("a rerun restores the subagent model fields", async () => {
    const { api, calls } = await serve();
    const request = { entry: "lead", input: "hello", subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST, DEEP] }, subagentModelId: DEEP };
    const first = await outcome(api.run(request as never));
    expect(first).toMatchObject({ status: "succeeded" });
    calls.length = 0;
    const again = await outcome(api.rerun(idOf(first)));
    expect(again).toMatchObject({ status: "succeeded",
      subagentModel: { policy: { mode: "allowed-list", modelIds: [FAST, DEEP] }, requested: DEEP, effective: DEEP } });
    expect(calls).toEqual([`lead@${PARENT}`, `helper@${DEEP}`, `lead@${PARENT}`]);
  });

  it("a team entry: fixed and inherit work, allowed-list without an id is refused before a run", async () => {
    const { api, calls } = await serve();
    const fixed = await outcome(api.run({ entry: "duo", input: "hello", subagentModelPolicy: { mode: "fixed" }, subagentModelId: FAST } as never));
    expect(fixed).toMatchObject({ status: "succeeded", subagentModel: { policy: { mode: "fixed" }, requested: FAST, effective: FAST } });
    expect(calls).toContain(`helper@${FAST}`);
    calls.length = 0;
    const inherit = await outcome(api.run({ entry: "duo", input: "hello", subagentModelPolicy: { mode: "inherit" } } as never));
    expect(inherit).toMatchObject({ status: "succeeded", subagentModel: { policy: { mode: "inherit" } } });
    expect(Object.hasOwn((inherit as { subagentModel?: object }).subagentModel ?? {}, "effective")).toBe(false);
    expect(calls.slice(0, 2)).toEqual([`lead@${PARENT}`, `helper@${PARENT}`]);
    const runs = (await api.listRuns()).runs.length;
    const error = await refusal(api.run({ entry: "duo", input: "hello", subagentModelPolicy: { mode: "allowed-list", modelIds: [FAST] } } as never));
    expect([error.status, error.code, (error.details as { field?: string }).field]).toEqual([400, "subagent_model_invalid", "subagentModelId"]);
    expect((await api.listRuns()).runs).toHaveLength(runs);
  });
});

describe("Studio subagent model on resume", () => {
  const selection = { policy: { mode: "fixed" }, requested: FAST, effective: FAST };
  function waiting(metadata: core.JsonObject): core.WorkflowRunRecord {
    return { status: "waiting", input: { input: "hello", metadata }, run: { status: "waiting", steps: [], checkpoints: [
      { id: "waiting", phase: "waiting", superstep: 1, nextNodeIds: ["answer"], state: { steps: [] } }
    ] } } as unknown as core.WorkflowRunRecord;
  }

  it("a resume keeps the frozen subagent model", () => {
    const result = studioResumeInput(waiting({ studioSubagentModel: selection }), { checkpointId: "waiting", metadata: { note: "follow-up" } });
    expect(result.metadata).toEqual({ studioSubagentModel: selection, note: "follow-up" });
  });

  it.each([
    ["change", { studioSubagentModel: selection }, { studioSubagentModel: { ...selection, requested: DEEP, effective: DEEP } }],
    ["add", {}, { studioSubagentModel: selection }],
    ["extend", { studioSubagentModel: { policy: { mode: "inherit" } } }, { studioSubagentModel: { effective: DEEP } }]
  ] as const)("a resume cannot %s the subagent model", (_name, original, extra) => {
    let caught: unknown;
    try { studioResumeInput(waiting(original as core.JsonObject), { checkpointId: "waiting", metadata: extra as core.JsonObject }); }
    catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(StudioProtocolError);
    expect(caught).toMatchObject({ code: "invalid_run", status: 400, details: { field: "metadata.studioSubagentModel", reserved: true } });
  });
});
