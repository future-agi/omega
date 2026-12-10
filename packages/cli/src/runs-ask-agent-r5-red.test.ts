import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agent, ASK_AGENT_TOOL_NAME, createOmega, type JsonObject, type TraceEvent } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { loadStudioProject, startStudioServer, StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runsCommand } from "./runs-command.js";
import { traceCommand } from "./trace-command.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.unstubAllEnvs(); }
});

function own(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  return (value as Record<string, unknown>)[key];
}

const ask = (id: string, args: JsonObject) => ({ content: "", toolCalls: [{ id, name: ASK_AGENT_TOOL_NAME, arguments: args }] });
const rootDir = fileURLToPath(new URL("../../../.omega/", import.meta.url));

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

async function fixture(lateFailureLane?: "local" | "off") {
  await mkdir(rootDir, { recursive: true });
  const dir = await mkdtemp(path.join(rootDir, "runs-ask-r5-red-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  vi.stubEnv("OMEGA_HOME", dir);
  vi.stubEnv("OMEGA_PROFILE", undefined);
  const release = gate();
  const toolCallsSettled = gate();
  const trace = { events: [] as TraceEvent[], record(event: TraceEvent) { this.events.push(event); } };
  const model = functionModel({ id: "scripted-r5-red", respond: async (req) => {
    const turns = req.messages.filter((message) => message.role === "tool").length;
    if (lateFailureLane !== undefined) {
      if (req.agent.id === "travel-desk") throw new Error("scripted provider error text");
      if (req.agent.id === "slow-desk") {
        if (turns > 0) return "Travel Desk could not answer.";
        await release.promise;
        return ask("nested-send", { agent: "travel-desk", request: "Which train leaves first?" });
      }
      return turns === 0 ? ask("ask-1", { agent: "slow-desk", request: "Find a train.", wait: "handle" }) : "Ask sent.";
    }
    if (req.agent.id === "slow-desk") { await release.promise; return "The night train has spare seats."; }
    if (req.agent.id === "travel-desk") return "Take the 07:40 train.";
    switch (turns) {
      case 0: return ask("ask-1", { agent: "slow-desk", request: "Is there a night train?" });
      case 1: return ask("ask-2", { agent: "payroll", request: "What is my allowance?" });
      case 2: return ask("ask-3", { agent: "travel-desk", request: "Which train leaves first?" });
      case 3: return ask("ask-5", { agent: "travel-desk", request: "Can you book a seat?" });
      default: toolCallsSettled.resolve(); await release.promise; return "I found your train.";
    }
  } });
  const plannerId = "trip-planner";
  const plannerName = "Trip Planner";
  const planner = agent({ id: plannerId, name: plannerName, instructions: "Plan a train trip.", model: model.id, memory: false });
  const app = createOmega({ providers: [model], trace, autoTracing: false,
    askAgents: { maxPerRun: 2, timeoutMs: lateFailureLane === undefined ? 250 : 5_000 }, agents: [
    planner,
    agent({ id: "slow-desk", name: "Night Desk", instructions: "Answer night train questions.", model: model.id, memory: false }),
    agent({ id: "travel-desk", name: "Travel Desk", instructions: "Answer timetable questions.", model: model.id, memory: false }),
    agent({ id: "payroll", name: "Payroll", instructions: "Answer allowances.", model: model.id, memory: false, askPolicy: { from: "none" } })
  ] });
  const modulePath = path.join(dir, "planner.ts");
  await writeFile(modulePath, "export {};\n");
  const { project } = await loadStudioProject({ name: "ask-r5-red", root: dir, source: "manifest", declarations: [
    { type: "module", kind: "agent", id: plannerId, label: plannerName, modulePath, module: "./planner.ts", export: "planner" }
  ] }, { env: {}, importModule: async () => ({ planner, app }) });
  expect(project.entries[0]?.loadError).toBeUndefined();
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(async () => { devStore.close(); });
  // Use standalone Studio: this direct listener has no Serve front to bind ask handles.
  const server = await startStudioServer({ project, devStore,
    ...(lateFailureLane === undefined ? {} : { contentLane: lateFailureLane }) });
  let activeRun: string | undefined;
  cleanups.push(async () => {
    release.resolve();
    try { if (activeRun !== undefined) await read(`/studio/v1/runs/${activeRun}/join`); }
    finally { await server.close(); }
  });
  const tokenFile = path.join(dir, "token");
  await writeFile(tokenFile, server.token, { mode: 0o600 });
  const flags = ["--server", server.url, "--token-file", tokenFile];
  async function read(route: string, body?: unknown, background = false): Promise<unknown> {
    const response = await fetch(`${server.url}${route}`, {
      headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...(background ? { prefer: "respond-async" } : {}) },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) })
    });
    const data: unknown = await response.json();
    expect(response.ok, `${route}: ${JSON.stringify(data)}`).toBe(true);
    return data;
  }
  async function startRun(): Promise<string> {
    const thread = await read("/studio/v1/threads", { entryId: plannerId });
    const run = await read(`/studio/v1/threads/${String(own(thread, "id"))}/chat/messages`, { message: "Plan a train trip." }, true);
    return activeRun = String(own(run, "id"));
  }
  async function pendingRun(): Promise<string> {
    const id = await startRun();
    await toolCallsSettled.promise;
    expect(own(await read(`/studio/v1/runs/${id}`), "status")).toBe("running");
    return id;
  }
  async function runs(id: string, ...options: string[]) {
    let stdout = "", stderr = "";
    const code = await runsCommand(["get", id, ...options, ...flags], { stdout: (part) => { stdout += part; }, stderr: (part) => { stderr += part; } });
    return { code, stdout, stderr };
  }
  async function getTrace(...args: string[]) {
    let stdout = "", stderr = "";
    const code = await traceCommand(["get", ...args], { stdout: { write: (part) => { stdout += part; } }, stderr: { write: (part) => { stderr += part; } } });
    return { code, stdout, stderr };
  }
  return { startRun, pendingRun, release: release.resolve, read, runs, getTrace, flags, dir, trace };
}

function childRun(tree: unknown, callId: string): string {
  const links = own(tree, "askedRuns");
  expect(Array.isArray(links)).toBe(true);
  const link = (links as unknown[]).find((row) => (own(row, "askCallId") ?? own(row, "callId")) === callId);
  const id = own(link, "toRunId") ?? own(link, "runId");
  expect(id, `the live tree links ${callId}`).toMatch(/^run_/);
  return String(id);
}

function linesFor(output: string, callId: string): string {
  return output.split("\n").filter((line) => line.includes(callId)).join("\n");
}

const ID_HINT = "On the same server and token, omega runs list --json lists workflow run IDs in runs[].id. To list a workflow's recorded agent run IDs, run omega runs get <workflow-run-id> --json and check run.agentRuns.";

describe("round 5: human run and trace CLI", () => {
  it("shows a pending ask's child link in runs get before a collect", async () => {
    const f = await fixture();
    const id = await f.pendingRun();
    const child = childRun(await f.read(`/studio/v1/runs/${id}/trace-tree`), "ask-1");
    const result = await f.runs(id);
    expect(result.code).toBe(0);
    expect(linesFor(result.stdout, "ask-1"), "the pending ask shows the same child as the live tree").toContain(child);
  });

  it("accounts for every ask in runs get while the asking run is pending", async () => {
    const f = await fixture();
    const id = await f.pendingRun();
    const tree = await f.read(`/studio/v1/runs/${id}/trace-tree`);
    const result = await f.runs(id);
    expect(result.code).toBe(0);
    for (const call of ["ask-1", "ask-3"]) {
      expect.soft(linesFor(result.stdout, call), `${call}: matches the live tree's child`).toContain(childRun(tree, call));
    }
    expect.soft(linesFor(result.stdout, "ask-2"), "ask-2: explains the policy refusal").toMatch(/refus|policy|settings|not allowed|not permitted|denied/i);
    expect.soft(linesFor(result.stdout, "ask-5"), "ask-5: explains the exhausted limit").toMatch(/limit|budget|cap|already sent|quota/i);
  });

  it.each(["local", "off"] as const)("shows a late nested ask and its failed model request on the %s lane", async (lane) => {
    const f = await fixture(lane);
    const root = await f.startRun();
    await expect.poll(async () => own(await f.read(`/studio/v1/runs/${root}`), "status")).toBe("succeeded");
    const asking = childRun(await f.read(`/studio/v1/runs/${root}/trace-tree`), "ask-1");
    expect(own(await f.read(`/studio/v1/runs/${asking}`), "status")).toBe("running");
    f.release();
    await expect.poll(async () => own(await f.read(`/studio/v1/runs/${asking}`), "status")).toBe("succeeded");
    const asked = childRun(await f.read(`/studio/v1/runs/${asking}/trace-tree`), "nested-send");

    for (const command of [await f.runs(asking), await f.getTrace("--run", asking, ...f.flags), await f.getTrace("--run", asking, "--tree", ...f.flags)]) {
      expect(command.code, command.stderr).toBe(0);
      expect(command.stdout).toContain(`asked run ${asked}  Travel Desk  failed  ask call nested-send`);
    }
    const run = await f.runs(asked);
    expect(run.code, run.stderr).toBe(0);
    expect(run.stdout.startsWith(`${asked}  failed`)).toBe(true);
    expect(run.stdout).toContain(`asked by Night Desk (asked run ${asking}, ask call nested-send)${lane === "local" ? ': "Which train leaves first?"' : ""}\n`);
    expect(run.stdout).toContain("calls 1 model, 0 tool");
    for (const mode of [[], ["--tree"]]) {
      const trace = await f.getTrace("--run", asked, ...mode, ...f.flags);
      expect(trace.code, trace.stderr).toBe(0);
      expect(trace.stdout).toMatch(/(?:model scripted-r5-red|scripted-r5-red  model)  failed/);
      expect(trace.stdout).toContain(`asked by Night Desk (asked run ${asking}, ask call nested-send)${lane === "local" ? ': "Which train leaves first?"' : ""}\n`);
      expect(trace.stdout).not.toContain("scripted provider error text");
    }
  });

  it("quotes the sending question and names the workflow run in all child views", async () => {
    const f = await fixture();
    const parent = await f.pendingRun();
    const child = childRun(await f.read(`/studio/v1/runs/${parent}/trace-tree`), "ask-3");
    const question = "Which train leaves first?";
    for (const suffix of ["", "/trace", "/trace-tree"]) {
      expect.soft(own(await f.read(`/studio/v1/runs/${child}${suffix}`), "askedBy")).toEqual({
        runId: parent, callId: "ask-3", agentId: "trip-planner", agentName: "Trip Planner", question
      });
    }
    for (const result of [await f.runs(child), await f.getTrace("--run", child, ...f.flags), await f.getTrace("--run", child, "--tree", ...f.flags)]) {
      expect.soft(result.code, result.stderr).toBe(0);
      expect.soft(result.stdout).toContain(`asked by Trip Planner (workflow run ${parent}, ask call ask-3): "${question}"`);
    }
  });

  it("resolves the live asking agent run on the server without a trace file", async () => {
    const f = await fixture();
    const parent = await f.pendingRun();
    const received = f.trace.events.find((event) => event.kind === "agent.ask.received");
    const internalId = String(own(received?.data, "fromRunId"));
    expect(internalId).toMatch(/^run_/);
    for (const result of [await f.runs(internalId), await f.getTrace(internalId, "--tree", ...f.flags),
      await f.getTrace("--run", internalId, ...f.flags)]) {
      expect.soft(result.code, result.stderr).toBe(0);
      expect.soft(result.stdout).toContain(`internal agent run ${internalId} → workflow run ${parent}`);
    }
    f.release();
    await f.read(`/studio/v1/runs/${parent}/join`);
    const json = await f.runs(parent, "--json");
    expect.soft(own(own(JSON.parse(json.stdout), "run"), "agentRuns")).toEqual([{ nodeId: "trip-planner", runId: internalId }]);
  });

  it("names the server workflow run ID in the missing-run hint", async () => {
    const f = await fixture();
    const id = "run_missing";
    for (const result of [await f.runs(id), await f.getTrace("--run", id, "--tree", ...f.flags)]) {
      expect.soft(result.code).toBe(1);
      expect.soft(result.stderr).toContain(ID_HINT);
    }
  });

  it("makes a file trace's asking-run backlink usable or explains the two ID namespaces", async () => {
    const f = await fixture();
    const id = await f.pendingRun();
    const tree = await f.read(`/studio/v1/runs/${id}/trace-tree`);
    const child = childRun(tree, "ask-3");
    const received = f.trace.events.find((event) => event.runId === child && event.kind === "agent.ask.received");
    expect(received).toBeDefined();
    const internalId = own(received?.data, "fromRunId");
    expect(internalId).toMatch(/^run_/);
    expect(internalId).not.toBe(id);
    const file = path.join(f.dir, "traces.json");
    await writeFile(file, JSON.stringify({ events: f.trace.events }));
    const local = await f.getTrace(received!.traceId, "--trace-file", file);
    expect(local.code).toBe(0);
    const backlink = linesFor(local.stdout, "agent.ask.received");
    expect(backlink).not.toBe("");
    const linked = backlink.includes(id) ? id : String(internalId);
    const remote = await f.getTrace("--run", linked, "--tree", ...f.flags);
    if (remote.code === 0) {
      expect(remote.stdout).toContain(id);
    } else {
      expect(`${backlink}\n${remote.stderr}`, "an internal-only backlink is explained, rather than leaving a generic 404")
        .toMatch(/workflow run (?:id|ID)[\s\S]*internal agent run (?:id|ID)|internal agent run (?:id|ID)[\s\S]*workflow run (?:id|ID)/i);
    }
  });
});
