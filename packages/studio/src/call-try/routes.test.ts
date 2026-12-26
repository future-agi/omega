// Try this call against the setting a turn ran with (S2-TRACE verdict 2), through the real /studio/v1 routes, in
// process, on the Research team sample as it ships (its graph, agents and read-only tools), with the house model and a
// second model scripted under their ids (deterministic, keyless). A turn that ran with a setting (the writer on another
// model at 0.9; a researcher offered no tool) is tried as recorded: the call goes out on that model, at that
// temperature, with those tools, and nothing is "changed". The try's starting point says the same and names the
// setting. A setting made from a try (`studioTriedSettingConfig`, what Rerun from this step and Use for new turns write)
// keeps the rest of the turn's setting, so the rerun runs the writer on the model and temperature the try ran on. A
// deleted setting is rebuilt from what the turn recorded; a turn as written starts from the agent's own. An agent entry
// (the fixture's `support`, opened in Chat) is tried on its own module's model, a project-provided id (round-2 finding 2).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createOmega, InMemoryTraceSink, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  STUDIO_COMPONENT_SCHEMAS, studioTriedSettingConfig, validateStudioJsonSchema, withStudioToken,
  type StudioCallTryResult, type StudioCallTryStart, type StudioRunView, type StudioTraceModelCall, type StudioTraceTree
} from "@omega/studio-protocol";
import { HOUSE_MODEL } from "../../samples/support-desk/entries/house-model.ts";
import { acmeDocs, acmeNumbers } from "../../samples/support-desk/entries/research-data.ts";
import { team } from "../../samples/support-desk/entries/research-team.ts";
import { app as supportApp, support as supportAgent } from "../../fixtures/studio-fixture/entries/support.ts";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const TOKEN = "studio_unit_test_token_call_try_setting_000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const ALT = "alt-writer-model";
/** A listed model whose answers say OpenAI served them on its priority tier. */
const LISTED = "openai:gpt-5.4";
const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, totalTokens: input + output });
const hasToolResult = (request: ModelRequest) => request.messages.some((message) => message.role === "tool");

/** Every model request a scripted model was sent: its agent, model, temperature, tools and system message. */
const sent: Array<{ agent: string; model: string; temperature: number | undefined; tools: string[]; system: string }> = [];

function scripted(id: string) {
  return functionModel({
    id,
    respond: async (request) => {
      const system = request.messages.find((message) => message.role === "system")?.content;
      sent.push({ agent: request.agent.id, model: id, temperature: request.temperature, tools: request.tools.map((tool) => tool.name), system: typeof system === "string" ? system : "" });
      const agent = request.agent.id;
      if (agent === "writer") return { content: `Refunds rose (written on ${id}).`, usage: usage(300, 40), ...(id === LISTED ? { raw: { service_tier: "priority" } } : {}) };
      const name = agent === "numbers-researcher" ? "acme_numbers" : "acme_docs";
      if (hasToolResult(request) || request.tools.length === 0) return { content: `${agent} found three facts.`, usage: usage(220, 30) };
      return { content: "", usage: usage(120, 12), toolCalls: [{ id: `${name}-${sent.length}`, name, arguments: name === "acme_numbers" ? { metrics: [] } : { topics: ["refunds"] } }] };
    }
  });
}

let server: StudioServerHandle;
let devStore: StudioDevStore;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-studio-call-try-"));
  const app = createOmega({ providers: [scripted(HOUSE_MODEL), scripted(ALT), scripted(LISTED)], tools: [acmeNumbers, acmeDocs], trace: new InMemoryTraceSink() });
  const body = loadWorkflowEntry(team, { module: { app }, where: "./entries/research-team.ts#team" });
  const project: StudioProject = {
    name: "call-try-unit", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [
      { id: "research-team", kind: "team", label: "Research team", source: { module: "./entries/research-team.ts", export: "team" }, body },
      {
        id: "support", kind: "agent", label: "Support", source: { module: "./entries/support.ts", export: "support" },
        body: loadChatAgentEntry(supportAgent, { module: { app: supportApp, support: supportAgent }, where: "./entries/support.ts#support" })
      }
    ]
  };
  devStore = await StudioDevStore.open({ location: path.join(dir, "studio", "studio.sqlite") });
  server = await startStudioServer({ token: TOKEN, project, devStore });
}, 60_000);

afterAll(async () => {
  await server?.close();
  devStore?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call<T>(method: string, route: string, body?: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(server.url + route, body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T };
}

async function turn(preset?: { id: string }): Promise<StudioRunView> {
  const started = await call<StudioRunView>("POST", "/studio/v1/runs", { entry: "research-team", input: { question: "Why did refunds go up?" }, ...(preset === undefined ? {} : { preset }) });
  expect(started.body.status, JSON.stringify(started.body).slice(0, 400)).toBe("succeeded");
  return started.body;
}

async function modelCall(runId: string, nodeId: string): Promise<StudioTraceModelCall> {
  const tree = (await call<StudioTraceTree>("GET", `/studio/v1/runs/${runId}/trace-tree`)).body;
  return tree.nodes.find((node): node is StudioTraceModelCall => node.kind === "model" && node.nodeId === nodeId)!;
}

const tryPath = (runId: string, callId: string) => `/studio/v1/runs/${runId}/calls/${encodeURIComponent(callId)}/try`;

describe("Try this call on a turn that ran with a setting (the writer on another model at 0.9)", () => {
  let presetId: string;
  let run: StudioRunView;
  let writer: StudioTraceModelCall;

  beforeAll(async () => {
    const preset = await call<{ id: string }>("POST", "/studio/v1/entries/research-team/presets", {
      name: "Alt writer", config: { nodes: { writer: { model: ALT, temperature: 0.9 } } }
    });
    expect(preset.status).toBe(201);
    presetId = preset.body.id;
    run = await turn({ id: presetId });
    writer = await modelCall(run.id, "writer");
    expect(sent.filter((item) => item.agent === "writer").at(-1)).toMatchObject({ model: ALT, temperature: 0.9 });
  }, 60_000);

  it("starts from what the turn ran with, and names the setting with its configuration", async () => {
    const start = await call<StudioCallTryStart>("GET", tryPath(run.id, writer.call.callId));
    expect(start.status).toBe(200);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioCallTryStart" }, start.body, document)).toEqual([]);
    expect(start.body).toMatchObject({ nodeId: "writer", model: ALT, temperature: 0.9, tools: [], allowedTools: [] });
    expect(start.body.setting).toEqual({
      preset: { id: presetId, name: "Alt writer", version: 1 }, config: { nodes: { writer: { model: ALT, temperature: 0.9 } } }, rebuilt: false
    });
  });

  it("prices the try at the rates of the tier that served it", async () => {
    const tried = await call<StudioCallTryResult>("POST", tryPath(run.id, writer.call.callId), { model: LISTED });
    expect(tried.status).toBe(200);
    // gpt-5.4 on the priority tier: $5 in and $30 out, twice its list price.
    expect(tried.body).toMatchObject({ price: { inputPerMillionUsd: 5, outputPerMillionUsd: 30 }, costUsd: expect.closeTo((300 * 5 + 40 * 30) / 1e6, 12) });
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioCallTryResult" }, tried.body, document)).toEqual([]);
  });

  it("as recorded, sends the call on the turn's model at the turn's temperature, and nothing is changed", async () => {
    const before = sent.length;
    const tried = await call<StudioCallTryResult>("POST", tryPath(run.id, writer.call.callId), {});
    expect(tried.status).toBe(200);
    expect(tried.body).toMatchObject({ model: ALT, temperature: 0.9, changed: [] });
    expect(tried.body).toMatchObject({ route: { kind: "project-provider", providerId: ALT } });
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioCallTryResult" }, tried.body, document)).toEqual([]);
    expect(sent.slice(before)).toEqual([expect.objectContaining({ agent: "writer", model: ALT, temperature: 0.9 })]);
    // The temperature the turn ran with, sent again, is no change either.
    expect((await call<StudioCallTryResult>("POST", tryPath(run.id, writer.call.callId), { temperature: 0.9 })).body.changed).toEqual([]);
    expect((await call<StudioCallTryResult>("POST", tryPath(run.id, writer.call.callId), { temperature: 0.2 })).body.changed).toEqual(["temperature"]);
  });

  it("Rerun from this step with the setting a try writes runs the writer on the model and temperature the try ran on, with the tried instructions", async () => {
    const prompt = writer.call.content!.prompt.filter((message) => ["system", "user", "assistant", "tool"].includes(message.role))
      .map((message) => ({ role: message.role, content: message.role === "system" ? "Write it in one line." : message.content }));
    const before = sent.length;
    const tried = await call<StudioCallTryResult>("POST", tryPath(run.id, writer.call.callId), { messages: prompt });
    expect(tried.body.changed).toEqual(["messages"]);
    expect(sent.slice(before)).toEqual([expect.objectContaining({ model: ALT, temperature: 0.9, system: "Write it in one line." })]);
    // What useTrySettings writes: the turn's setting with only the tried instructions on the writer's node.
    const start = (await call<StudioCallTryStart>("GET", tryPath(run.id, writer.call.callId))).body;
    const config = studioTriedSettingConfig(start.setting.config, "writer", { instructions: "Write it in one line." });
    expect(config).toEqual({ nodes: { writer: { model: ALT, temperature: 0.9, instructions: "Write it in one line." } } });
    const asTried = await call<{ id: string; activeVersion: number }>("POST", "/studio/v1/entries/research-team/presets", { name: "Writer as tried", config });
    expect(asTried.status).toBe(201);
    const checkpoint = [...run.checkpoints].reverse().find((item) => item.nextNodeIds.includes("writer"))!;
    const rerunFrom = sent.length;
    const forked = await call<{ run: StudioRunView }>("POST", `/studio/v1/runs/${run.id}/fork`, {
      checkpointId: checkpoint.id, preset: { id: asTried.body.id, version: asTried.body.activeVersion }, reason: "Rerun from Writer with the settings tried"
    });
    expect(forked.status).toBe(201);
    expect(forked.body.run.status).toBe("succeeded");
    const rerun = sent.slice(rerunFrom);
    expect(rerun.map((item) => item.agent)).toEqual(["writer"]);
    expect(rerun[0]).toMatchObject({ model: ALT, temperature: 0.9, system: "Write it in one line." });
    // The turn it came from still says it ran with Alt writer.
    expect((await call<StudioRunView>("GET", `/studio/v1/runs/${run.id}`)).body.preset).toMatchObject({ id: presetId, name: "Alt writer" });
  });

  it("a setting that is gone is rebuilt from what the turn recorded it changed", async () => {
    const deleted = await call<{ presetId: string }>("DELETE", `/studio/v1/presets/${presetId}`);
    expect(deleted.status).toBe(200);
    const start = await call<StudioCallTryStart>("GET", tryPath(run.id, writer.call.callId));
    expect(start.body.setting).toEqual({
      preset: { id: presetId, name: "Alt writer", version: 1 }, config: { nodes: { writer: { model: ALT, temperature: 0.9 } } }, rebuilt: true
    });
    expect(start.body.temperature).toBe(0.9);
  });
});

describe("Try this call on a researcher whose setting offered it no tool, and on a turn as written", () => {
  it("offers the tools the turn offered, as recorded, and says the agent's own as what a try may offer", async () => {
    const preset = await call<{ id: string }>("POST", "/studio/v1/entries/research-team/presets", { name: "No numbers tool", config: { nodes: { numbers: { tools: [] } } } });
    const run = await turn({ id: preset.body.id });
    const numbers = await modelCall(run.id, "numbers");
    const start = (await call<StudioCallTryStart>("GET", tryPath(run.id, numbers.call.callId))).body;
    expect([start.tools, start.allowedTools]).toEqual([[], ["acme_numbers"]]);
    const before = sent.length;
    const tried = await call<StudioCallTryResult>("POST", tryPath(run.id, numbers.call.callId), {});
    expect([tried.body.tools, tried.body.changed]).toEqual([[], []]);
    expect(sent.slice(before)).toEqual([expect.objectContaining({ agent: "numbers-researcher", tools: [] })]);
    expect((await call<StudioCallTryResult>("POST", tryPath(run.id, numbers.call.callId), { tools: ["acme_numbers"] })).body.changed).toEqual(["tools"]);
  });

  it("a turn as written starts from the agent's own settings and no setting", async () => {
    const run = await turn(undefined);
    const writer = await modelCall(run.id, "writer");
    const start = (await call<StudioCallTryStart>("GET", tryPath(run.id, writer.call.callId))).body;
    expect(start).toMatchObject({ model: HOUSE_MODEL, temperature: null, tools: [], setting: { preset: null, config: {}, rebuilt: false } });
    expect(studioTriedSettingConfig(start.setting.config, "writer", { temperature: 0.4 })).toEqual({ nodes: { writer: { temperature: 0.4 } } });
  }, 60_000);

  it("refuses a call the turn does not have and a turn that does not exist, reading nothing else", async () => {
    const run = (await call<{ runs: Array<{ id: string }> }>("GET", "/studio/v1/runs")).body.runs[0]!;
    const missing = await call<{ error: { code: string } }>("GET", tryPath(run.id, "model_nope"));
    expect([missing.status, missing.body.error.code]).toEqual([404, "call_not_found"]);
    expect((await call<{ error: { code: string } }>("GET", tryPath("workflow_run_nope", "model_nope"))).status).toBe(404);
  });
});

describe("Try this call on an agent entry (opened in Chat): its own module's model, a project-provided id", () => {
  it("GET and POST agree: the start is the turn's, and the try goes out on the module's provider at the tried temperature", async () => {
    const preset = await call<{ id: string }>("POST", "/studio/v1/entries/support/presets", {
      name: "Warm support", config: { nodes: { support: { temperature: 0.5 } } }
    });
    expect(preset.status, JSON.stringify(preset.body)).toBe(201);
    const started = await call<StudioRunView>("POST", "/studio/v1/runs", { entry: "support", input: { message: "Where is my parcel?" }, preset: { id: preset.body.id } });
    expect(started.body.status, JSON.stringify(started.body).slice(0, 400)).toBe("succeeded");
    const answer = await modelCall(started.body.id, "support");
    expect(answer.call.model).toBe("support-function-deterministic");
    const start = await call<StudioCallTryStart>("GET", tryPath(started.body.id, answer.call.callId));
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ nodeId: "support", model: "support-function-deterministic", temperature: 0.5 });
    // Before the fix: 422 model_unavailable, "No provider here serves support-function-deterministic".
    const tried = await call<StudioCallTryResult & { error?: unknown }>("POST", tryPath(started.body.id, answer.call.callId), { temperature: 0.3 });
    expect(tried.status, JSON.stringify(tried.body)).toBe(200);
    expect(tried.body).toMatchObject({ model: "support-function-deterministic", temperature: 0.3, changed: ["temperature"] });
    expect(tried.body.reply).toMatch(/\[t=0\.3\]$/);
  }, 60_000);
});

describe("Try this call on a vendor model with no credential (the route is off by default)", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("answers like any model nobody provides (422 model_unavailable, never the 502 of a call that failed), naming the variable, with no request leaving", async () => {
    // The route calls Try in this process, which reads this process's environment: no vendor key, none for the gateway either.
    for (const name of ["OPENAI_API_KEY", "AGENTCC_API_KEY", "AGENTCC_BASE_URL"]) vi.stubEnv(name, undefined);
    const run = await turn(undefined);
    const writer = await modelCall(run.id, "writer");
    const real = globalThis.fetch;
    const outside: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(server.url)) { outside.push(url); return Promise.reject(new TypeError("a test reaches only its own server")); }
      return real(input, init);
    });
    const tried = await call<{ error: { code: string; message: string } }>("POST", tryPath(run.id, writer.call.callId), { model: "openai:gpt-4o-mini" });
    expect([tried.status, tried.body.error.code], JSON.stringify(tried.body)).toEqual([422, "model_unavailable"]);
    expect(tried.body.error.message).toBe("No credential for openai:gpt-4o-mini: set OPENAI_API_KEY.");
    expect(outside, "no request of any kind left this process").toEqual([]);
  }, 60_000);
});
