// An `omega init` project's JSON workflow runs with the tools and skills its omega.capabilities.json declares,
// as `omega run` registers them: real files in a temp directory, the real loader and the run executor, the
// echo model (no network). Without the file, or with a tool it does not declare, the agent contract blocks.
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OmegaRuntime, PROJECT_CAPABILITIES_PROTOCOL } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { runStudioAttempt } from "../runs/executor.js";
import { loadStudioProject } from "./entry-loader.js";
import { discoverStudioProject } from "./manifest.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

const agent = (tools: string[], skills: string[]) => ({ id: "init-agent", name: "Init Agent", model: "echo", instructions: "Answer.", tools, skills });
const workflow = (tools: string[], skills: string[]) => ({
  id: "init-workflow", name: "Init Workflow", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "agent", kind: "agent", config: { agent: agent(tools, skills) } },
    { id: "final", kind: "output", config: { inputFrom: "agent" } }
  ],
  edges: [{ id: "input-agent", source: "input", target: "agent", kind: "next" }, { id: "agent-final", source: "agent", target: "final", kind: "next" }]
});
const capabilities = {
  protocol: PROJECT_CAPABILITIES_PROTOCOL,
  tools: [{ name: "search_docs", description: "Search reviewed documentation.", result: { scaffoldStatus: "stubbed" } }],
  skills: [{ name: "triage", version: "0.0.0", description: "Triage", instructions: "Plan first." }]
};

async function initProject(files: Record<string, unknown>): Promise<string> {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-studio-init-")));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
}

async function workflowEntry(dir: string) {
  const { project } = await loadStudioProject(discoverStudioProject(dir), { env: {} });
  return project.entries.find((entry) => entry.id === "workflow")!;
}

async function run(dir: string) {
  const fixture = (await workflowEntry(dir)).body!.fixture!;
  return runStudioAttempt(fixture, { input: { input: "hello from init", sessionId: "s1" }, onEvent: () => undefined });
}

describe("an omega init project's JSON workflow", () => {
  it("runs with the declared tools (explicit stubs, named relative to the project) and skills", async () => {
    const dir = await initProject({
      "omega.workflow.json": workflow(["search_docs"], ["triage"]),
      "omega.agent.json": agent(["search_docs"], ["triage"]),
      "omega.capabilities.json": capabilities
    });
    const entry = await workflowEntry(dir);
    expect(entry.loadError).toBeUndefined();
    const runtime = entry.body!.fixture!.runnerOptions!.runtime as OmegaRuntime;
    const stub = runtime.tools.get("search_docs")!;
    expect(stub.annotations?.metadata).toMatchObject({ projectCapabilityStub: true, preview: true, declaredIn: "./omega.capabilities.json" });
    expect(await stub.execute({ q: "x" }, {} as never)).toMatchObject({ status: "stubbed", evidence: { declaredIn: "./omega.capabilities.json", replaceBeforeProduction: true } });
    expect(runtime.skills.get("triage")).toBeDefined();
    const output = await run(dir);
    expect(output.status).toBe("succeeded");
    expect(output.steps.find((step) => step.nodeId === "agent")).toMatchObject({ status: "succeeded" });
  });

  it("explicit capabilities keep their stub contract without importing companion tools or skills", async () => {
    const dir = await initProject({
      "omega.workflow.json": workflow(["search_docs"], ["triage"]),
      "omega.capabilities.json": capabilities,
      "tools.ts": "throw new Error('companion tools must not load');",
      "skills.ts": "throw new Error('companion skills must not load');"
    });
    const imports: string[] = [];
    const { project } = await loadStudioProject(discoverStudioProject(dir), {
      env: {},
      importModule: async (url) => { imports.push(url); throw new Error("unexpected companion import"); }
    });
    expect(imports).toEqual([]);
    const entry = project.entries.find((item) => item.id === "workflow")!;
    expect(entry.loadError).toBeUndefined();
    const runtime = entry.body!.fixture!.runnerOptions!.runtime as OmegaRuntime;
    expect(runtime.tools.get("search_docs")!.annotations?.metadata).toMatchObject({ projectCapabilityStub: true });
    expect((await run(dir)).status).toBe("succeeded");
  });

  // What `omega init` writes (omega.agent.json beside omega.capabilities.json): the agent entry must chat in Studio on
  // the same declared capabilities as the workflow, not stop at "agent can't run here" on the project's own template.
  it("its JSON agent entry can chat on the declared capabilities (explicit stubs), without importing companion code", async () => {
    const dir = await initProject({
      "omega.workflow.json": workflow(["search_docs"], ["triage"]),
      "omega.agent.json": agent(["search_docs"], ["triage"]),
      "omega.capabilities.json": capabilities,
      "tools.ts": "throw new Error('companion tools must not load');",
      "skills.ts": "throw new Error('companion skills must not load');"
    });
    const imports: string[] = [];
    const { project } = await loadStudioProject(discoverStudioProject(dir), {
      env: {},
      importModule: async (url) => { imports.push(url); throw new Error("unexpected companion import"); }
    });
    expect(imports).toEqual([]);
    const entry = project.entries.find((item) => item.id === "agent")!;
    expect(entry.loadError).toBeUndefined();
    const fixture = entry.body!.fixture;
    expect(fixture, "the agent entry has something to chat on").toBeDefined();
    const runtime = (fixture!.app as unknown as { runtime: OmegaRuntime }).runtime;
    const stub = runtime.tools.get("search_docs")!;
    expect(stub.annotations?.metadata).toMatchObject({ projectCapabilityStub: true, preview: true, declaredIn: "./omega.capabilities.json" });
    expect(runtime.skills.get("triage")).toBeDefined();
    const output = await runStudioAttempt(fixture!, { input: { input: "hello from init", sessionId: "s1" }, onEvent: () => undefined });
    expect(output.status).toBe("succeeded");
    expect(output.steps.find((step) => step.nodeId === "init-agent")).toMatchObject({ status: "succeeded" });
  });

  it("a JSON agent entry whose spec names an undeclared tool still loads but its chat turn is blocked by the contract", async () => {
    const dir = await initProject({ "omega.agent.json": agent(["search_docs", "send_email"], []), "omega.capabilities.json": capabilities });
    const { project } = await loadStudioProject(discoverStudioProject(dir), { env: {} });
    const fixture = project.entries.find((item) => item.id === "agent")!.body!.fixture!;
    const output = await runStudioAttempt(fixture, { input: { input: "hello", sessionId: "s1" }, onEvent: () => undefined });
    expect(output.status).toBe("refused");
    expect(JSON.stringify(output.output)).toContain("No tool is registered for 'send_email'");
  });

  it("without omega.capabilities.json the agent contract still blocks the run, as before", async () => {
    const dir = await initProject({ "omega.workflow.json": workflow(["search_docs"], ["triage"]) });
    const entry = await workflowEntry(dir);
    expect(entry.body!.fixture!.runnerOptions).toBeUndefined();
    const output = await run(dir);
    expect(output.status).toBe("refused");
    expect(JSON.stringify(output.output)).toContain("No tool is registered for 'search_docs'");
  });

  it("a tool the file does not declare still blocks: a declaration never makes an arbitrary spec runnable", async () => {
    const dir = await initProject({ "omega.workflow.json": workflow(["search_docs", "send_email"], ["triage"]), "omega.capabilities.json": capabilities });
    const output = await run(dir);
    expect(output.status).toBe("refused");
    const text = JSON.stringify(output.output);
    expect(text).toContain("No tool is registered for 'send_email'");
    expect(text).not.toContain("'search_docs'");
  });

  it("a capabilities file that does not parse is the entry's own load error, without the excerpt JSON.parse quotes", async () => {
    const dir = await initProject({
      "omega.workflow.json": workflow(["search_docs"], []),
      "omega.agent.json": agent([], []),
      "omega.capabilities.json": '{ "tools": [ sk-unquoted-1234567890 ] }'
    });
    const { project } = await loadStudioProject(discoverStudioProject(dir), { env: {} });
    const byId = new Map(project.entries.map((entry) => [entry.id, entry]));
    expect(byId.get("workflow")!.loadError).toEqual({ code: "invalid_entry", message: "./omega.capabilities.json is not valid JSON: JSON Unexpected character at line 1 column 14", hint: null });
    expect(byId.get("agent")!.loadError).toEqual(byId.get("workflow")!.loadError);
    const wrong = await initProject({ "omega.workflow.json": workflow([], []), "omega.capabilities.json": { protocol: "other/v9", tools: [] } });
    expect((await workflowEntry(wrong)).loadError!.message).toBe(
      `./omega.capabilities.json cannot be used: ./omega.capabilities.json declares protocol 'other/v9'; this build understands ${PROJECT_CAPABILITIES_PROTOCOL}.`
    );
  });
});
