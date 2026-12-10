/**
 * Live model text from society and named-team members: `member.delta` for every member model call (with its kind),
 * and the member-tagged namespace a named team's listener hears. Scripted providers only; no model call leaves the process.
 */
import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  runNamedTeam,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type NamedTeamMemberInput,
  type SocietyMemberEvent,
  type SocietyRuntimeOptions,
  type TraceEvent,
} from "./index.js";
import { runSocietyTree, type Charter } from "./society-tree.js";
import { createMockEmergenceProvider, functionModel } from "./testing.js";

const TOKEN = "LIVE-ONLY-STREAM-TOKEN";
const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "research gather information explore planning" },
  { id: "cy", name: "Cy", capabilities: "test verify validate critic review" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "critic", description: "test verify validate", required: true },
];
const PLAN = [
  { id: "notes", objective: "Write the release note for the version that ships next", role: "explore", dependsOn: [], successCriterion: "names the version" },
  { id: "bugs", objective: "List the bugs fixed this month", role: "review", dependsOn: [], successCriterion: "a list" },
];

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const systemOf = (req: ModelRequest): string => [req.agent.instructions, ...req.messages.filter((m) => m.role === "system").map((m) => textOf(m.content))].join("\n");
const toolResults = (req: ModelRequest): string[] => req.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));

/** A scripted worker that asks once, answers, and integrates; it streams one distinctive token before each reply. */
function streamingWorker(): ModelProvider {
  const inner = functionModel({
    id: "streaming-worker",
    respond: async (req) => {
      const sys = systemOf(req);
      if (req.agent.name === "society-integrator") return "Integrated answer.";
      if (/asks you a question|hands you a piece of/u.test(sys)) return "Version 2.4.0 ships next.";
      if (/Complete subtask bugs/u.test(sys)) return "BUGS FIXED: the upload timeout.";
      if (/Complete subtask notes/u.test(sys)) {
        const offered = req.tools.find((t) => t.name === "ask_member");
        if (toolResults(req).length === 0 && offered !== undefined) {
          const ids = ((offered.inputSchema["properties"] as Record<string, { enum?: string[] }>)["memberId"]?.enum) ?? [];
          return { content: "", toolCalls: [{ id: "call-ask-1", name: "ask_member", arguments: { memberId: ids[0] ?? "nobody", question: "Which version ships next?", context: "release note" } }] };
        }
        return `Release note. From my colleague: ${toolResults(req).join(" ")}`;
      }
      return "ok";
    },
  });
  return {
    id: inner.id, supports: inner.supports,
    generate: (req) => inner.generate(req),
    async *stream(req): AsyncIterable<ModelStreamEvent> {
      const response = await inner.generate(req);
      yield { kind: "model.stream.delta", content: `${TOKEN} ` };
      yield { kind: "model.stream.completed", response };
    },
  } as ModelProvider;
}

function societyOptions(over: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    decompositionAuthority: "fixed",
    workerProvider: streamingWorker(),
    askMember: true,
    integrate: true,
    integratorMode: "rewrite",
    ...over,
  };
}

type Delta = Extract<SocietyMemberEvent, { kind: "member.delta" }>;
const occurrences = (value: unknown): number => JSON.stringify(value).split(TOKEN).length - 1;
const deltasOf = (events: readonly SocietyMemberEvent[]): Delta[] => events.filter((e): e is Delta => e.kind === "member.delta");

describe("society member model streams", () => {
  it("emits member.delta with a call kind for the owner, an ask_member answer and the integrator; the text stays out of every trace", async () => {
    const events: SocietyMemberEvent[] = [];
    const phase: TraceEvent[] = [];
    const recorded: TraceEvent[] = [];
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "stream-desk" }, societyOptions({
      onMemberEvent: (e) => events.push(e),
      phaseTrace: { sink: { record: (e) => { phase.push(e); } }, runId: "run-phase" },
      recordTo: { sink: { record: (e) => { recorded.push(e); } }, runId: "run-record" },
    }));
    expect(result.status).toBe("completed");
    const deltas = deltasOf(events);
    expect(deltas.every((d) => d.text.includes(TOKEN))).toBe(true);
    const callKinds = new Set(deltas.map((d) => d.callKind));
    expect(callKinds.has("subtask")).toBe(true);
    expect(callKinds.has("ask")).toBe(true);
    expect(callKinds.has("integrate")).toBe(true);
    for (const d of deltas) {
      expect(typeof d.model).toBe("string");
      expect(typeof d.turn).toBe("number");
    }
    expect(phase.length).toBeGreaterThan(0);
    expect(recorded.length).toBeGreaterThan(0);
    expect(JSON.stringify(phase)).not.toContain(TOKEN);
    // The runtime builds a member's artifact from its streamed deltas, so the token is the artifact too and the recorded trace holds it
    // there. Listening must add no further copy: a run with the same sinks and no member listener records exactly as many.
    const baseline: TraceEvent[] = [];
    await runSociety("Ship the release note", CANDIDATES, { societyId: "stream-desk" }, societyOptions({
      recordTo: { sink: { record: (e) => { baseline.push(e); } }, runId: "run-baseline" },
    }));
    expect(occurrences(baseline)).toBeGreaterThan(0);
    expect(occurrences(recorded)).toBe(occurrences(baseline));
    expect(recorded.filter((e) => /delta|progress|stream/u.test(e.kind))).toEqual([]);
    expect(phase.filter((e) => /delta|progress|stream/u.test(e.kind))).toEqual([]);
  });

  it("the tree trace carries member progress as an id and a length, never the text", async () => {
    const charter: Charter = {
      goal: "Ship the release note", successCriteria: ["names the version"],
      budget: { steps: 8, depthRemaining: 0 }, authorityScope: ["read"],
    };
    const traceSink: NonNullable<NonNullable<Parameters<typeof runSocietyTree>[3]>["traceSink"]> = [];
    await runSocietyTree(charter, CANDIDATES, {}, { traceSink, runtimeOptions: societyOptions() });
    const progress = traceSink.filter((e) => e.kind === "agent.task.progress");
    expect(progress.length).toBeGreaterThan(0);
    for (const e of progress) {
      expect(e.metadata?.["text"]).toBeUndefined();
      expect(e.metadata?.["length"]).toBeGreaterThan(0);
      expect(typeof e.metadata?.["memberId"]).toBe("string");
      expect(typeof e.metadata?.["subtaskId"]).toBe("string");
    }
    expect(JSON.stringify(progress)).not.toContain(TOKEN);
    // The token appears in the tree trace only where the member's finished summary carries it, never in a progress event.
    expect(occurrences(traceSink)).toBe(occurrences(traceSink.filter((e) => e.kind !== "agent.task.progress")));
  });

  it("forwards a member's tokens to the enclosing run's forward, tagged member:<id>", async () => {
    const heard: { id: string; ns: readonly string[] | undefined }[] = [];
    const { withModelStreamForward } = await import("./index.js");
    await withModelStreamForward((event, from) => { if (event.kind === "model.stream.delta") heard.push({ id: from.segment, ns: from.ns }); }, () =>
      runSociety("Ship the release note", CANDIDATES, { societyId: "stream-fwd" }, societyOptions()));
    expect(heard.length).toBeGreaterThan(0);
    expect(heard.every((h) => /^member:(ana|cy)$/u.test(h.id))).toBe(true);
  });

  it("with no listener the member event kinds are exactly the lifecycle sequence it was before", async () => {
    const events: SocietyMemberEvent[] = [];
    await runSociety("Ship the release note", CANDIDATES, { societyId: "stream-plain" }, {
      roles: ROLES,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider(PLAN),
      decompositionAuthority: "fixed",
      workerProvider: functionModel({ id: "plain", respond: () => "A plain artifact." }),
      onMemberEvent: (e) => events.push(e),
    });
    expect(events.map((e) => e.kind)).toEqual([
      "member.assigned", "member.delta", "member.completed", "member.assigned", "member.delta", "member.completed",
    ]);
  });
});

describe("named team model streams", () => {
  it("gives the team's listener each member's deltas tagged ns [member:<id>] and the member the plain event", async () => {
    const team = {
      id: "team-1", name: "Team", revision: "r1",
      members: CANDIDATES,
    };
    const plan = createMockDecompositionProvider(PLAN);
    const heard: { text: string; ns: readonly string[] | undefined }[] = [];
    const plain: (readonly string[] | undefined)[] = [];
    const result = await runNamedTeam("team-1", "Ship the release note", {
      loadTeam: async () => team,
      planner: { decompositionProvider: plan, roles: ROLES },
      executeMember: async (memberId: string, input: NamedTeamMemberInput) => {
        const ctx = { turn: 1, model: "m" } as never;
        await input.onModelStreamEvent?.({ kind: "model.stream.delta", content: `${TOKEN}-${memberId}` }, ctx);
        plain.push((ctx as { ns?: readonly string[] }).ns);
        return input.kind === "integration" ? "One answer" : `artifact-${input.subtaskId}`;
      },
      onModelStreamEvent: (event, ctx) => {
        if (event.kind === "model.stream.delta") heard.push({ text: String(event.content), ns: ctx.ns });
      },
    });
    expect(result.status).toBe("completed");
    expect(heard.length).toBeGreaterThanOrEqual(2);
    for (const h of heard) {
      const id = h.text.slice(`${TOKEN}-`.length);
      expect(h.ns).toEqual([`member:${id}`]);
    }
    expect(plain.every((ns) => ns === undefined)).toBe(true);
  });

  it("with no listener the member input carries no stream hook", async () => {
    const team = { id: "team-2", name: "Team", revision: "r1", members: CANDIDATES };
    const seen: boolean[] = [];
    await runNamedTeam("team-2", "Ship the release note", {
      loadTeam: async () => team,
      planner: { decompositionProvider: createMockDecompositionProvider(PLAN), roles: ROLES },
      executeMember: async (_id: string, input: NamedTeamMemberInput) => {
        seen.push(input.onModelStreamEvent !== undefined);
        return input.kind === "integration" ? "One answer" : `artifact-${input.subtaskId}`;
      },
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => !s)).toBe(true);
  });
});
