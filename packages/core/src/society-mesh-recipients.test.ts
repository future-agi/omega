/**
 * Conformance (EMG-03, F-TREE-04): the society tree's open mesh lets agents talk across branches. A message
 * goes only to a member seated in ANOTHER node that still has a lane to run, that member's next input
 * contains it, `crossNode` is counted by the recipient's node, and delivered-but-unread messages are
 * counted. With no such member (one node, or every other node finished) nothing is sent. Public
 * `@omega/core` surface only; scripted members.
 */
import { describe, expect, it } from "vitest";
import { createSocietyMeshBus, runSociety, runSocietyTree, type ModelRequest, type SocietyMeshBus } from "./index.js";
import { functionModel } from "./testing.js";

const CANDS = [
  { id: "agent-1-researcher", name: "Researcher", capabilities: "gathers information explores problem space" },
  { id: "agent-2-implementer", name: "Implementer", capabilities: "implements solution" },
  { id: "agent-3-critic", name: "Critic", capabilities: "reviews critiques correctness" },
  { id: "agent-4-aux", name: "Aux", capabilities: "general helper" },
];

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const userText = (req: ModelRequest): string => req.messages.filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");

interface MemberInput { readonly member: string; readonly subtask: string; readonly input: string }

/**
 * Plans two sequential lanes per team (`<team>-1`, then `<team>-2`) and one lane at the root. Bolt's first
 * lane is slow, so Bolt still has a lane to run when Acme's first lane finishes.
 */
function treeModel(inputs: MemberInput[]) {
  return functionModel({
    id: "tree-scripted",
    respond: async (req) => {
      const user = userText(req);
      const goal = /^Society goal: (.*)$/mu.exec(user)?.[1];
      if (goal !== undefined) {
        const team = /Acme/u.test(goal) ? "acme" : /Bolt/u.test(goal) ? "bolt" : undefined;
        const subtasks = team === undefined
          ? [{ id: "decide", objective: "Pick the supplier from the two quotes", role: "review", dependsOn: [], successCriterion: "one supplier" }]
          : [
              { id: `${team}-1`, objective: `Get the ${team} price list`, role: "explore", dependsOn: [], successCriterion: "a price" },
              { id: `${team}-2`, objective: `Write the ${team} quote from the price list`, role: "implement", dependsOn: [`${team}-1`], successCriterion: "a quote" },
            ];
        return { content: JSON.stringify({ mode: "society", rationale: "two steps per team", subtasks }) };
      }
      const m = /You are agent (\S+)\. Complete subtask ([^:]+):/u.exec(String(req.agent.instructions));
      if (m === null) return { content: "ok" };
      inputs.push({ member: m[1]!, subtask: m[2]!, input: user });
      if (m[2] === "bolt-1") await new Promise((resolve) => setTimeout(resolve, 60));
      return { content: `${m[2]} done by ${m[1]}: unit price ${m[2]!.startsWith("acme") ? "12" : "15"} EUR` };
    },
  });
}

const charter = (goal: string, depthRemaining: number) => ({ goal, successCriteria: [goal], budget: { steps: 6, depthRemaining }, authorityScope: ["execute"] });

type MeshLogMessage = { from: string; to: string; nodeFrom?: string; nodeTo?: string; crossNode: boolean; content: string; read?: boolean };

describe("open mesh recipients", () => {
  it("a two-team tree exchanges at least one message across teams, and the recipient's next input contains it", async () => {
    const inputs: MemberInput[] = [];
    const model = treeModel(inputs);
    let n = 0;
    const live: { kind: string; metadata?: unknown }[] = [];
    const result = await runSocietyTree(charter("Pick a supplier", 2), CANDS.slice(0, 3), { societyId: "two" }, {
      initialSubSocietyCharters: [charter("Quote supplier Acme", 1), charter("Quote supplier Bolt", 1)],
      mesh: { enabled: true },
      onEvent: (event) => { live.push(event); },
      idGen: () => `t${++n}`,
      runtimeOptions: { decompositionProvider: model, workerProvider: model, maxPeerRounds: 0, askMember: false },
    });

    const stats = result.mesh?.stats as { delivered: number; crossNode: number; read: number; unread: number } | undefined;
    const messages = ((result.mesh?.log as { messages?: MeshLogMessage[] } | undefined)?.messages ?? []).filter((m) => !(m as { blocked?: boolean }).blocked);
    expect(stats?.delivered).toBeGreaterThanOrEqual(1);
    expect(stats?.crossNode).toBe(stats?.delivered);
    expect(stats?.read).toBeGreaterThanOrEqual(1);
    expect(stats?.unread).toBe((stats?.delivered ?? 0) - (stats?.read ?? 0));
    for (const message of messages) {
      // Addressed to a seat in another node.
      expect(message.nodeTo).toBeDefined();
      expect(message.nodeTo).not.toBe(message.nodeFrom);
    }
    // At least one recipient's next lane input contains the message it was sent.
    const readMessages = messages.filter((m) => m.read === true);
    expect(readMessages.length).toBeGreaterThanOrEqual(1);
    const reached = readMessages.filter((m) =>
      inputs.some((i) => i.member === m.to && i.input.includes("Messages from peers across the society") && i.input.includes(m.content.slice(0, 60))));
    expect(reached.length).toBe(readMessages.length);
    // The tree's live events (onEvent) name the recipient's node. (They are not in result.events: F-TREE-14.)
    const meshEvents = live.filter((e) => e.kind === "agent.mesh.message");
    expect(meshEvents.length).toBe(stats?.delivered);
    expect(meshEvents.every((e) => typeof (e.metadata as Record<string, unknown>)["nodeTo"] === "string")).toBe(true);
  });

  it("one node sends nothing: no member is seated in another node (the unassigned candidate is never messaged)", async () => {
    const inputs: MemberInput[] = [];
    const model = treeModel(inputs);
    let n = 0;
    const live: { kind: string }[] = [];
    const result = await runSocietyTree(charter("Decide how sum() treats non-numbers", 0), CANDS, { societyId: "one" }, {
      mesh: { enabled: true },
      onEvent: (event) => { live.push(event); },
      idGen: () => `o${++n}`,
      runtimeOptions: { decompositionProvider: model, workerProvider: model, maxPeerRounds: 0, askMember: false },
    });
    expect(result.mesh?.stats).toMatchObject({ delivered: 0, crossNode: 0 });
    expect(live.filter((e) => e.kind === "agent.mesh.message")).toHaveLength(0);
  });
});

describe("a mesh bus without seats", () => {
  it("still runs: each member reads its whole inbox, and nothing is posted (no seat is known)", async () => {
    const inputs: MemberInput[] = [];
    const model = treeModel(inputs);
    let id = 0;
    const seated = createSocietyMeshBus({ roster: CANDS.map((c) => c.id), nowIso: () => "2026-10-24T00:00:00.000Z", idGen: () => `m${++id}` });
    for (const c of CANDS) seated.send("zed", c.id, "The 2019 quote was replaced in 2024.", {});
    // A bus written before seat, recipients and read: only the original members.
    const legacy: SocietyMeshBus = {
      protocol: seated.protocol,
      send: seated.send, inbox: seated.inbox, log: seated.log, roster: seated.roster, register: seated.register, stats: seated.stats,
    };
    const result = await runSociety("Decide how sum() treats non-numbers", CANDS, { societyId: "legacy-bus" }, {
      decompositionProvider: model, workerProvider: model, maxPeerRounds: 0, meshBus: legacy,
    });
    expect(result.subtaskExecution?.some((lane) => lane.state === "done")).toBe(true);
    expect(inputs.some((i) => i.input.includes("The 2019 quote was replaced in 2024."))).toBe(true);
    expect(legacy.log()).toHaveLength(CANDS.length);
  });
});

describe("runSociety seats on the bus", () => {
  it("seats only the lanes that have not started: a lane leaves its seat when it is claimed", async () => {
    let id = 0;
    const bus = createSocietyMeshBus({ roster: CANDS.map((c) => c.id), nowIso: () => "2026-10-24T00:00:00.000Z", idGen: () => `s${++id}` });
    const seenFromElsewhere: Record<string, string[]> = {};
    const inputs: MemberInput[] = [];
    const planner = treeModel(inputs);
    const model = functionModel({
      id: "seat-scripted",
      respond: async (req) => {
        const m = /You are agent (\S+)\. Complete subtask ([^:]+):/u.exec(String(req.agent.instructions));
        if (m === null) return planner.generate(req);
        // What a member of another node could reach while this lane runs.
        seenFromElsewhere[m[2]!] = bus.recipients("elsewhere", "zed").map((r) => r.subtaskId);
        return { content: `${m[2]} done` };
      },
    });
    const result = await runSociety("Quote supplier Acme", CANDS, { societyId: "seat-node" }, {
      decompositionProvider: model, workerProvider: model, maxPeerRounds: 0, meshBus: bus,
    });
    expect(result.subtaskExecution?.map((lane) => lane.state)).toEqual(["done", "done"]);
    // While acme-1 runs only acme-2 is still seated; while acme-2 runs nothing is.
    expect(seenFromElsewhere).toEqual({ "acme-1": ["acme-2"], "acme-2": [] });
  });
});

describe("mesh bus seats", () => {
  it("lists recipients only among other nodes' pending lanes, counts crossNode by the recipient's node, and tracks reads", () => {
    let id = 0;
    const bus = createSocietyMeshBus({ roster: ["a", "b", "c"], nowIso: () => "2026-10-24T00:00:00.000Z", idGen: () => `m${++id}` });
    bus.seat("n1", [{ memberId: "a", subtaskId: "s1" }]);
    bus.seat("n2", [{ memberId: "b", subtaskId: "s2" }, { memberId: "a", subtaskId: "s3" }]);
    // From a in n1: n2's lanes, other agents first, then a's own seat in n2; never n1's.
    expect(bus.recipients("n1", "a")).toEqual([
      { nodeId: "n2", memberId: "b", subtaskId: "s2" },
      { nodeId: "n2", memberId: "a", subtaskId: "s3" },
    ]);
    expect(bus.recipients("n2", "b")).toEqual([{ nodeId: "n1", memberId: "a", subtaskId: "s1" }]);
    // Nothing pending elsewhere once n2 has no lanes left.
    bus.seat("n2", []);
    expect(bus.recipients("n1", "a")).toEqual([]);
    const same = bus.send("a", "b", "same node", { nodeFrom: "n1", nodeTo: "n1", crossNode: true });
    expect(same.crossNode).toBe(false);
    const cross = bus.send("a", "b", "other node", { nodeFrom: "n1", nodeTo: "n2" });
    expect(cross.crossNode).toBe(true);
    expect(bus.stats()).toMatchObject({ delivered: 2, crossNode: 1, read: 0, unread: 2 });
    // b's lane in n2 reads only what was addressed to its seat in n2.
    expect(bus.read("b", "n2", "s2").map((m) => m.content)).toEqual(["other node"]);
    expect(bus.stats()).toMatchObject({ read: 1, unread: 1 });
    expect(bus.log().find((m) => m.content === "other node")?.readBy).toEqual({ nodeId: "n2", subtaskId: "s2" });
  });

  it("decides crossNode by the two nodes when both are known (from the send or nodeOf), and by the hint only otherwise", () => {
    const nodes: Record<string, string> = { a: "n1", b: "n1" };
    const bus = createSocietyMeshBus({ roster: ["a", "b", "x"], nodeOf: (agentId) => nodes[agentId] });
    // nodeOf puts a and b in one node: the sender's crossNode hint is ignored.
    expect(bus.send("a", "b", "hint ignored", { crossNode: true }).crossNode).toBe(false);
    // x has no node: the hint decides, and without one it is false.
    expect(bus.send("a", "x", "hint used", { crossNode: true }).crossNode).toBe(true);
    expect(bus.send("a", "x", "no hint").crossNode).toBe(false);
  });
});
