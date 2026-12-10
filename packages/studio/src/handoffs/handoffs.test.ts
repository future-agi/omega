// Handoff routes and delegations in one process: the fixture's `handoffs` team (a function model, scripted and
// deterministic) through the real team kind, runner, dev store and routes. The projected routes equal the routes the
// agent specs declare (worked out here from the agents themselves), locks included; a run's delegations are stored
// in its log once each (`studio.handoff`, in the events mode), land on their routes, and replay the same after a restart.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSpec, AgentWorkflow } from "@omega/core";
import {
  foldStudioHandoffs, StudioClient, studioHandoffDelegationOfFrame,
  type StudioHandoffDelegation, type StudioHandoffGraph, type StudioModeFrame
} from "@omega/studio-protocol";
import * as handoffsModule from "../../fixtures/studio-fixture/entries/handoffs.js";
import * as teamModule from "../../fixtures/studio-fixture/entries/team.js";
import { teamEntryKind } from "../project/kinds/team.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The routes the specs declare, worked out here: each agent's handoffs and policy targets, to the nodes running them. */
function declaredRoutes(team: AgentWorkflow, specs: readonly AgentSpec[]): Array<[string, string, boolean]> {
  const nodeOf = (agentId: string) => team.nodes.filter((node) => node.config?.agentId === agentId).map((node) => node.id);
  return specs.flatMap((spec) => {
    const targets = [...new Set([...(spec.handoffs ?? []), ...(spec.handoffPolicies ?? []).map((policy) => policy.toAgentId)])];
    return targets.flatMap((to) => nodeOf(to).flatMap((toNode) => nodeOf(spec.id).map((fromNode): [string, string, boolean] =>
      [fromNode, toNode, spec.handoffPolicies?.find((policy) => policy.toAgentId === to)?.requireApproval === true])));
  });
}

function project(dir: string): StudioProject {
  const handoffs = teamEntryKind.load(handoffsModule.handoffs, { module: handoffsModule, where: "./entries/handoffs.ts#handoffs" });
  const team = teamEntryKind.load(teamModule.team, { module: teamModule, where: "./entries/team.ts#team" });
  return {
    name: "w14-handoffs", root: dir, source: "manifest", secretValues: [],
    entries: [
      { id: "handoffs", kind: "team", label: "Support handoffs", source: { module: "./entries/handoffs.ts", export: "handoffs" }, body: handoffs },
      { id: "team", kind: "team", label: "team", source: { module: "./entries/team.ts", export: "team" }, body: team }
    ]
  };
}

async function serve(dir: string): Promise<{ server: StudioServerHandle; client: StudioClient; close(): Promise<void> }> {
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: project(dir), devStore });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await server.close(); devStore.close(); };
  cleanups.push(close);
  return { server, client: new StudioClient({ baseUrl: server.url, token: server.token }), close };
}

async function get<T>(server: StudioServerHandle, route: string): Promise<{ status: number; body: T }> {
  const response = await fetch(`${server.url}${route}`, { headers: { authorization: `Bearer ${server.token}` } });
  return { status: response.status, body: await response.json() as T };
}

async function delegations(client: StudioClient, runId: string): Promise<Array<{ id: string | undefined; delegation: StudioHandoffDelegation }>> {
  const out: Array<{ id: string | undefined; delegation: StudioHandoffDelegation }> = [];
  await client.streamRunModes(runId, ["events"], {
    lastEventId: "0",
    onFrame: (frame) => {
      if (frame.event !== "events") return;
      const delegation = studioHandoffDelegationOfFrame(JSON.parse(frame.data) as StudioModeFrame);
      if (delegation !== undefined) out.push({ id: frame.id, delegation });
    }
  }).done;
  return out;
}

describe("handoff routes and delegations (function model: scripted, deterministic)", () => {
  it("fake-detector: the projected routes equal the routes the specs declare, with locks exactly on requireApproval", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-w14-handoffs-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const { server } = await serve(dir);
    const { status, body } = await get<StudioHandoffGraph>(server, "/studio/v1/entries/handoffs/handoffs");
    expect(status).toBe(200);
    const specs = [handoffsModule.triage.spec, handoffsModule.researcher.spec, handoffsModule.writer.spec];
    const expected = declaredRoutes(handoffsModule.handoffs, specs);
    expect(body.routes.map((route) => [route.fromNodeId, route.toNodeId, route.requireApproval])).toEqual(expected);
    expect(expected.filter(([, , locked]) => locked)).toHaveLength(2);
    expect(body.elsewhere).toEqual([{ fromAgentId: "writer", toAgentId: "auditor", requireApproval: false }]);
    const notes = body.routes.find((route) => route.fromAgentId === "researcher")!;
    expect(notes).toMatchObject({ declaredIn: ["handoffs", "handoffPolicies"], edgeIds: ["agent-2-agent-3"],
      policy: { purpose: "Hand the notes to the writer", trustLevel: "trusted", expectedEvidence: ["notes"] } });
    expect(body.agents.map((agent) => [agent.agentId, agent.nodeIds, agent.handoffs])).toEqual([
      ["triage", ["agent_1_triage"], ["researcher", "writer"]], ["researcher", ["agent_2_researcher"], ["writer"]],
      ["writer", ["agent_3_writer"], ["triage", "auditor"]]
    ]);
    expect((await get(server, "/studio/v1/entries/team/handoffs")).body).toMatchObject({ routes: [], elsewhere: [] });
    expect((await get(server, "/studio/v1/entries/nope/handoffs")).status).toBe(404);
    expect((await get<{ capabilities: string[] }>(server, "/studio/v1/info")).body.capabilities).toContain("handoffs");
  });

  it("a run's delegations are stored once each, land on their routes, and replay the same after a restart; custom stays empty", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-w14-delegations-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const first = await serve(dir);
    const run = await first.client.run({ entry: "handoffs", input: "Where is my refund for order A-1001?" });
    expect(run.status).toBe("succeeded");
    const live = await delegations(first.client, run.id);
    expect(live.map((item) => [item.delegation.edgeId, item.delegation.from.agentId, item.delegation.to.agentId])).toEqual([
      ["input-agent-1", null, "triage"], ["agent-1-agent-2", "triage", "researcher"], ["agent-2-agent-3", "researcher", "writer"]
    ]);
    expect(new Set(live.map((item) => item.delegation.taskId)).size).toBe(3);
    const graph = (await get<StudioHandoffGraph>(first.server, "/studio/v1/entries/handoffs/handoffs")).body;
    const fold = foldStudioHandoffs(graph, [...live, ...live].map((item) => item.delegation));
    expect(fold.routes.map((item) => [item.route.id, item.delegations.length])).toEqual([
      ["agent_1_triage->agent_2_researcher", 1], ["agent_1_triage->agent_3_writer", 0], ["agent_2_researcher->agent_3_writer", 1],
      ["agent_3_writer->agent_1_triage", 0]
    ]);
    expect(fold).toMatchObject({ offRoute: [], other: 1 });
    const custom: string[] = [];
    const onFrame = (frame: { event: string; data: string }) => { if (frame.event === "custom") custom.push(frame.data); };
    await first.client.streamRunModes(run.id, ["custom"], { lastEventId: "0", onFrame }).done;
    expect(custom).toEqual([]);
    await first.close();
    const second = await serve(dir);
    expect(await delegations(second.client, run.id)).toEqual(live);
  });

  it("a team with no declared routes still records its delegations; one between agents is off-route", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-w14-team-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const { server, client } = await serve(dir);
    const run = await client.run({ entry: "team", input: "Where is order A-1001?" });
    expect(run.status).toBe("succeeded");
    const graph = (await get<StudioHandoffGraph>(server, "/studio/v1/entries/team/handoffs")).body;
    const fold = foldStudioHandoffs(graph, (await delegations(client, run.id)).map((item) => item.delegation));
    expect(fold.routes).toEqual([]);
    expect(fold.offRoute.map((one) => [one.from.agentId, one.to.agentId])).toEqual([["researcher", "writer"]]);
    expect(fold.other).toBe(1);
  });
});
