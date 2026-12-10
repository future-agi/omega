import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { assertOmegaAgentObservation, observationMapper, observeOmegaAgent, OMEGA_AGENT_OBSERVATION_KINDS, type OmegaAgentObservation } from "./observe.js";
import { listOmegaAgentSessions, readOmegaAgentSession } from "./session-read.js";
import { sessionPaths } from "./session-store.js";
import type { OmegaAgentEvent } from "./types.js";
import { agentId, call, cleanup, workspace } from "./phase3.fixture.js";

// The Studio-facing contract, against one deterministic run: delegation, an in-process approval, a durable
// suspension, then a resume, all observed through the public surface only.
const dirs: string[] = [];
afterEach(() => cleanup(dirs));

function assertStream(stream: readonly OmegaAgentObservation[]): void {
  for (const o of stream) assertOmegaAgentObservation(o);
  const streamId = stream[0]!.streamId;
  expect(stream.map((o) => o.seq)).toEqual(stream.map((_, i) => i + 1));
  expect(stream.every((o) => o.streamId === streamId && o.id === `${streamId}:${o.seq}`)).toBe(true);
  expect(new Set(stream.map((o) => o.id)).size).toBe(stream.length);
  expect(stream[0]!.kind).toBe("run.started");
  expect(stream.at(-1)!.kind).toBe("run.finished");
  expect(stream.filter((o) => o.kind === "run.finished")).toHaveLength(1);
  // Specialists' events are flattened, each tied to a delegation the parent started earlier.
  const started = new Set<string>();
  for (const o of stream) {
    if (o.kind === "delegation.started") started.add(String(o.data.callId));
    if (o.agentPath.length > 0) expect(started.has(o.delegationCallId!)).toBe(true);
  }
  expect(JSON.parse(JSON.stringify(stream))).toEqual(stream);
}


/** Same-name specialists share an app, but each invocation must retain its own host ancestry. */
async function nestedObservations(regions: readonly string[]): Promise<OmegaAgentObservation[]> {
  const root = await workspace(dirs);
  let arrived = 0;
  let release!: () => void;
  const helpersReady = new Promise<void>((resolve) => { release = resolve; });
  const provider = functionModel({ respond: async (request) => {
    const who = agentId(request);
    if (request.messages.some((m) => m.role === "tool")) return `${who} finished`;
    if (who === "omega-agents-application") return { toolCalls: regions.map((region) =>
      call(`lead-${region}`, "omega_delegate", { agent: "lead", task: region })) };
    const region = request.messages.find((m) => m.role === "user")?.content;
    if (typeof region !== "string" || !regions.includes(region)) throw new Error("Unexpected specialist task");
    if (who === "lead") return { toolCalls: [call("helper", "omega_delegate", { agent: "helper", task: region })] };
    // Force overlap even when both parent invocations use the same cached specialist app.
    arrived++; if (arrived === regions.length) release();
    await helpersReady;
    return { toolCalls: [call(`read-${region}`, "file_read", { path: `data/${region}.csv` })] };
  } });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral",
    maxDurationMs: 10_000, maxModelCalls: 32, maxToolCalls: 32, toolConcurrency: 2,
    delegation: { maxDepth: 2, maxConcurrent: 2, subagents: [
      { name: "lead", description: "Leads", instructions: "Delegate the task unchanged.", tools: ["omega_delegate", "file_read"] },
      { name: "helper", description: "Reads", instructions: "Read the requested region.", tools: ["file_read"] }
    ] } });
  const observations: OmegaAgentObservation[] = [];
  try {
    for await (const observation of observeOmegaAgent(handle, "Delegate each region.")) observations.push(observation);
  } finally { await handle.close(); }
  assertStream(observations);
  expect(observations.at(-1)!.data.status).toBe("completed");
  expect(arrived).toBe(regions.length);
  return observations;
}

describe("Omega Agents Phase 4 Studio observation surface", () => {
  it("observes live agent, tool, child and approval events, a suspension and its resume, and reads the session state", async () => {
    const root = await workspace(dirs);
    const counts: Record<string, number> = {};
    const provider = () => functionModel({ id: "m", respond: (request) => {
      const who = agentId(request); const n = counts[who] = (counts[who] ?? 0) + 1;
      if (who === "east") return n === 1 ? { toolCalls: [call("ce", "file_read", { path: "data/east.csv" })] } : "east total 255";
      if (n === 1) return { toolCalls: [call("d", "omega_delegate", { agent: "east", task: "Total data/east.csv." }), call("n", "file_write", { path: "notes.md", content: "east 255" }),
        call("r", "file_write", { path: "report.md", content: "East total: 255" })] };
      return "Report written.";
    } });
    // notes.md is approved in process; report.md suspends (the callback chooses), so both paths are observed.
    const config = { workspaceRoot: root, durableApprovals: true, approval: (request: { arguments: { path?: unknown } }) => request.arguments.path === "notes.md" ? true : "suspend" as const,
      delegation: { subagents: [{ name: "east", description: "Totals one CSV file", instructions: "Read the file and total it." }] } };
    const a = await createOmegaAgent({ provider: provider(), ...config });
    const raw: OmegaAgentEvent[] = [];
    const first: OmegaAgentObservation[] = [];
    const mapper = observationMapper();
    for await (const event of a.stream({ task: "Total east into report.md.", sessionId: "obs" })) { raw.push(event); first.push(...mapper.map(event)); }
    await a.close();
    assertStream(first);
    // Exactly one envelope per raw event: child wrappers become their inner event, nothing is invented.
    expect(first).toHaveLength(raw.length);
    const kinds = new Set(first.map((o) => o.kind));
    for (const kind of ["run.started", "model", "tool.started", "tool.finished", "approval.requested", "delegation.started", "delegation.finished", "run.suspended", "run.finished"]) {
      expect(kinds.has(kind as (typeof OMEGA_AGENT_OBSERVATION_KINDS)[number])).toBe(true);
    }
    expect(first.filter((o) => o.agentPath.join("/") === "east").map((o) => o.kind)).toEqual(expect.arrayContaining(["model", "tool.started", "tool.finished"]));
    const suspended = first.find((o) => o.kind === "run.suspended")!;
    const finished = first.at(-1)!;
    expect(finished.data.status).toBe("suspended");
    expect(suspended.data.pendingApproval).toEqual(finished.data.pendingApproval);
    expect(JSON.stringify(finished.data)).not.toContain("traceEvents");
    expect(first.filter((o) => o.kind === "approval.requested").map((o) => o.data.arguments)).toEqual([{ path: "notes.md", content: "east 255" }, { path: "report.md", content: "East total: 255" }]);
    expect(first.every((o) => o.sessionId === "obs")).toBe(true);

    // State API: the pending approval a UI shows is the one the stream reported; reading changes nothing.
    const state = sessionPaths(root, "obs").state;
    const before = await readFile(state, "utf8");
    const snapshot = await readOmegaAgentSession(root, "obs");
    expect(snapshot).toMatchObject({ protocol: "omega-agents-session-snapshot/v1", execution: "suspended", pendingApproval: suspended.data.pendingApproval, uncertainEffects: [] });
    expect(snapshot!.claim).toBeUndefined();
    // Nothing of the suspended turn is committed yet: the conversation and todos are as before the run.
    expect(snapshot!.transcript).toEqual([]);
    const listed = await listOmegaAgentSessions(root);
    expect(listed.sessions.map((s) => s.sessionId)).toEqual(["obs"]);
    expect(await readFile(state, "utf8")).toBe(before);

    // Resume through the same surface: the finished delegation is reused, not re-run.
    const b = await createOmegaAgent({ provider: provider(), ...config });
    const approvalId = String((suspended.data.pendingApproval as { approvalId: string }).approvalId);
    const second: OmegaAgentObservation[] = [];
    for await (const o of observeOmegaAgent(b, { sessionId: "obs", resume: { approvalId, decisions: { r: true } } })) second.push(o);
    await b.close();
    assertStream(second);
    expect(second.map((o) => o.kind).slice(0, 2)).toEqual(["run.started", "run.resumed"]);
    // Replayed calls carry their kept answer; a UI shows it instead of prompting again.
    expect(second.filter((o) => o.kind === "approval.requested").map((o) => [o.data.callId, o.data.decided])).toEqual([["r", true]]);
    expect(second.filter((o) => o.kind === "turn.committed").map((o) => o.data.turn)).toEqual([0]);
    expect(second.at(-1)!.data).toMatchObject({ status: "completed", output: "Report written." });
    // One suspension decides only what is still pending; the in-process approval of notes.md is kept, and both
    // the delegation and that write are replayed from the journal instead of running again.
    expect((suspended.data.pendingApproval as { requests: { callId: string }[] }).requests.map((r) => r.callId)).toEqual(["r"]);
    const finishedTools = second.filter((o) => o.kind === "tool.finished").map((o) => [o.data.tool, o.data.callId, o.data.ok, o.data.replayed]);
    expect(finishedTools).toEqual([["omega_delegate", "d", true, true], ["file_write", "n", true, true], ["file_write", "r", true, false]]);
    expect(counts.east).toBe(2);
    expect(await readFile(path.join(root, "notes.md"), "utf8")).toBe("east 255");
    expect(await readFile(path.join(root, "report.md"), "utf8")).toBe("East total: 255");
    expect((await readOmegaAgentSession(root, "obs"))?.execution).toBe("idle");
  });

  it("rejects malformed envelopes and keeps payloads bounded and JSON-only", () => {
    const mapper = observationMapper({ streamId: "s", now: () => new Date(0) });
    const [start] = mapper.map({ type: "start", sessionId: "x", persistence: "local" });
    const [tool] = mapper.map({ type: "tool-result", turn: 0, tool: "file_read", ok: true, result: { id: "c1", content: "y".repeat(10_000), metadata: { replayed: true } } });
    assertOmegaAgentObservation(start); assertOmegaAgentObservation(tool);
    expect(tool!.data).toMatchObject({ callId: "c1", replayed: true });
    expect(String(tool!.data.content).length).toBeLessThan(4_100);
    expect(() => assertOmegaAgentObservation({ ...start, id: "other" })).toThrow(/id/);
    expect(() => assertOmegaAgentObservation({ ...start, kind: "child" })).toThrow(/kind/);
    expect(() => assertOmegaAgentObservation({ ...start, extra: 1 })).toThrow(/unknown field/);
    expect(() => assertOmegaAgentObservation({ ...start, data: { when: new Date(0) } })).toThrow(/JSON/);
    expect(() => assertOmegaAgentObservation({ ...start, agentPath: ["east"] })).toThrow(/delegationCallId/);
  });

  it("preserves nested specialist model/tool ancestry", async () => {
    const observations = await nestedObservations(["east"]);
    const helper = observations.find((o) => o.kind === "delegation.started" && o.data.agent === "helper")!;
    const events = observations.filter((o) => o.delegationCallId === helper.data.callId);
    expect(events.map((o) => o.kind)).toEqual(expect.arrayContaining(["model", "tool.started", "tool.finished"]));
    for (const event of events) expect(event.agentPath).toEqual(["lead", "helper"]);
    expect(events.find((o) => o.kind === "tool.finished")).toMatchObject({
      delegationCallId: helper.data.callId, data: { tool: "file_read", callId: "read-east", ok: true }
    });
  });

  it("attributes nested delegation lifecycle to its parent", async () => {
    const observations = await nestedObservations(["east"]);
    const lead = observations.find((o) => o.kind === "delegation.started" && o.data.agent === "lead")!;
    const lifecycle = observations.filter((o) => o.kind.startsWith("delegation.") && o.data.agent === "helper");
    expect(lifecycle.map((o) => o.kind)).toEqual(["delegation.started", "delegation.finished"]);
    for (const event of lifecycle) expect(event).toMatchObject({
      agentPath: ["lead"], delegationCallId: lead.data.callId, data: { agent: "helper", depth: 2 }
    });
    expect(lifecycle[1]!.data.callId).toBe(lifecycle[0]!.data.callId);
    // Top-level delegation lifecycle remains at the root, not inside its own child context.
    const rootLifecycle = observations.filter((o) => o.kind.startsWith("delegation.") && o.data.agent === "lead");
    expect(rootLifecycle).toHaveLength(2);
    for (const event of rootLifecycle) { expect(event.agentPath).toEqual([]); expect(event.delegationCallId).toBeUndefined(); }
  });

  it("keeps concurrent invocations of the same lead separately attributable", async () => {
    const observations = await nestedObservations(["east", "west"]);
    const leads = observations.filter((o) => o.kind === "delegation.started" && o.data.agent === "lead");
    const helpers = observations.filter((o) => o.kind === "delegation.started" && o.data.agent === "helper");
    expect(leads).toHaveLength(2); expect(helpers).toHaveLength(2);
    expect(new Set([...leads, ...helpers].map((o) => o.data.callId)).size).toBe(4);
    for (const region of ["east", "west"]) {
      const lead = leads.find((o) => o.data.task === region)!;
      const helper = helpers.find((o) => o.data.task === region)!;
      expect(helper).toMatchObject({ agentPath: ["lead"], delegationCallId: lead.data.callId });
      const finished = observations.find((o) => o.kind === "delegation.finished" && o.data.callId === helper.data.callId)!;
      expect(finished).toMatchObject({ agentPath: ["lead"], delegationCallId: lead.data.callId, data: { status: "completed" } });
      const events = observations.filter((o) => o.delegationCallId === helper.data.callId);
      expect(events.map((o) => o.kind)).toEqual(expect.arrayContaining(["model", "tool.started", "tool.finished"]));
      for (const event of events) expect(event.agentPath).toEqual(["lead", "helper"]);
      expect(events.find((o) => o.kind === "tool.finished")).toMatchObject({
        data: { tool: "file_read", callId: `read-${region}`, ok: true }
      });
      expect(lead.seq).toBeLessThan(helper.seq);
      expect(helper.seq).toBeLessThan(events[0]!.seq);
      expect(events.at(-1)!.seq).toBeLessThan(finished.seq);
    }
  });
});
