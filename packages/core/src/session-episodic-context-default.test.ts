import { InMemoryMemoryStore } from "@omega/memory/stores";
import { describe, expect, it, vi } from "vitest";
import { assembleContextPack, renderContextPack, type ContextAssemblyOptions } from "./index.js";
import type { AgentSpec } from "./types.js";

// Deterministic fixtures only: an in-memory store, no model call.
type Policy = NonNullable<AgentSpec["memory"]>;
const base: Policy = { enabled: true, scopes: ["workspace"] };
const agentWith = (memory: Policy): AgentSpec => ({ id: "agent_sg", name: "SG", instructions: "Answer.", model: "echo", memory });

async function turnsStore(withTurns = true): Promise<InMemoryMemoryStore> {
  const memory = new InMemoryMemoryStore();
  const put = (session: string, index: number, timestamp: string, role: "user" | "assistant", content: string) =>
    memory.put({
      scope: "workspace", workspaceId: "ws_sg", kind: "episodic", tags: ["conversation"], importance: 0.3, content,
      metadata: { source: {
        version: "conversation-raw/v1", conversationId: session, sessionId: session, turnIndex: index, turnId: `${session}:${index}`,
        speaker: role === "user" ? "dana" : "agent_sg", role, timestamp, coordinateSystem: "stored-record",
        originalSpan: { start: 0, end: content.length }, participants: [{ id: "dana", name: "Dana" }, { id: "agent_sg", name: "SG" }]
      } }
    });
  if (withTurns) {
    await put("b", 1, "2026-01-08T09:00:00.000Z", "assistant", "Great progress with Max.");
    await put("a", 0, "2026-01-01T10:00:00.000Z", "user", "I adopted a beagle named Max.");
    await put("b", 0, "2026-01-08T09:00:00.000Z", "user", "Max learned to sit.");
  }
  await memory.put({ scope: "workspace", workspaceId: "ws_sg", kind: "semantic", tags: [], importance: 0.5, content: "Max is a beagle who likes the park." });
  return memory;
}

async function pack(memory: InMemoryMemoryStore, policy: Policy = base, options?: object) {
  return assembleContextPack({
    memory, agent: agentWith(policy), input: { input: "What did Max the beagle learn?", workspaceId: "ws_sg" },
    context: { runId: "r", traceId: "t", sessionId: "s", agent: agentWith(policy), workspaceId: "ws_sg" },
    ...(options === undefined ? {} : { options: options as ContextAssemblyOptions })
  });
}
const render = async (...args: Parameters<typeof pack>) => renderContextPack(await pack(...args));

describe("session-grouped context is on by default for agent recall", () => {
  it("SESSION_GROUPED_DEFAULT_ON_EQUALS_EXPLICIT_TRUE", async () => {
    const memory = await turnsStore();
    const dflt = await render(memory);
    expect(dflt).toContain("Session 1 — 2026-01-01T10:00:00.000Z");
    expect(dflt).toBe(await render(memory, base, { sessionGroupedContext: true }));
  });

  it("SESSION_GROUPED_STAYS_ON_WITH_ASSEMBLY_ONLY_POLICY", async () => {
    const memory = await turnsStore();
    const on = await render(memory, base, { sessionGroupedContext: true });
    expect(await render(memory, { ...base, retrieval: { derivedNotes: true } })).toContain("Session 1 — ");
    expect(on).toContain("Session 1 — ");
  });

  it("SESSION_GROUPED_OWN_DATA_FALSE_TURNS_OFF_AND_RESTORES_UNGROUPED", async () => {
    const memory = await turnsStore();
    const off = await render(memory, base, { sessionGroupedContext: false });
    expect(off).not.toContain("Session 1 — ");
    expect(off).not.toContain("Other memories:");
    // same bytes as every non-own-data-true spelling of "off" for the pre-flip contract (string, inherited, accessor are UNSET → default ON)
    const get = vi.fn(() => { throw new Error("sessionGroupedContext getter ran"); });
    for (const options of [
      Object.create({ sessionGroupedContext: false }),
      Object.defineProperty({}, "sessionGroupedContext", { get, enumerable: true })
    ]) expect(await render(memory, base, options)).toBe(await render(memory));
    expect(get).not.toHaveBeenCalled();
  });

  it("SESSION_GROUPED_POLICY_OWN_DATA_FALSE_TURNS_OFF_AND_NEVER_REACHES_A_STORE_QUERY", async () => {
    const memory = await turnsStore();
    const search = vi.spyOn(memory, "search");
    const off = await render(memory, { ...base, retrieval: { sessionGroupedContext: false } });
    expect(off).toBe(await render(memory, base, { sessionGroupedContext: false }));
    expect(off).not.toContain("Session 1 — ");
    expect(search.mock.calls.every((call) => !Object.hasOwn((call[0].retrieval ?? {}) as object, "sessionGroupedContext"))).toBe(true);
    // A ranking policy replaces the default profile, so the key is unset and grouping is off, as for every other default.
    expect(await render(memory, { ...base, retrieval: { mode: "hybrid" } })).not.toContain("Session 1 — ");
    expect(await render(memory, { ...base, retrieval: { mode: "hybrid", sessionGroupedContext: true } })).toContain("Session 1 — ");
  });

  it("SESSION_GROUPED_WITHOUT_RAW_TURNS_IS_BYTE_IDENTICAL_TO_UNGROUPED", async () => {
    const memory = await turnsStore(false);
    expect(await render(memory)).toBe(await render(memory, base, { sessionGroupedContext: false }));
  });

  it("SESSION_GROUPED_KEPT_RECORD_IDS_UNDER_A_TIGHT_BUDGET_ARE_RECORDED", async () => {
    const memory = await turnsStore();
    const ids = async (options: object) => (await pack(memory, { ...base, contextBudget: 60 }, options)).entries.map((entry) => entry.record.content);
    const on = await ids({ sessionGroupedContext: true });
    const off = await ids({ sessionGroupedContext: false });
    // Recorded deliberately: headers cost tokens, so grouping may keep fewer records than ungrouped under a budget.
    expect(on.length).toBeLessThanOrEqual(off.length);
    expect(await ids({})).toStrictEqual(on);
  });

  it("SESSION_GROUPED_KEEPS_ANSWER_CONTRACT_AND_SOURCE_BASIS_LINES", async () => {
    const memory = await turnsStore();
    const dflt = (await render(memory)).split("\n");
    const off = (await render(memory, base, { sessionGroupedContext: false })).split("\n");
    const contract = (lines: string[]) => lines.filter((line) => !/^Session \d+ — |^Other memories:/u.test(line) && !/^\s*(\[|-|\d)/u.test(line) && !line.includes("ctxv_"));
    expect(contract(dflt).slice(0, 3)).toStrictEqual(contract(off).slice(0, 3));
  });
});

describe("episodicContext is on by default for agent recall", () => {
  async function sent(policy: Policy, options?: object): Promise<Record<string, unknown> | undefined> {
    const memory = await turnsStore();
    const search = vi.spyOn(memory, "search");
    await pack(memory, policy, options);
    return search.mock.calls[0]?.[0].retrieval as Record<string, unknown> | undefined;
  }

  it("EPISODIC_DEFAULT_ON_WITH_NO_POLICY", async () => {
    expect((await sent(base))?.episodicContext).toBe(true);
  });

  it("EPISODIC_STAYS_ON_WITH_ASSEMBLY_ONLY_POLICY", async () => {
    expect((await sent({ ...base, retrieval: { derivedNotes: true } }))?.episodicContext).toBe(true);
  });

  it("EPISODIC_OWN_DATA_FALSE_IN_RANKING_POLICY_STAYS_OFF", async () => {
    expect((await sent({ ...base, retrieval: { mode: "hybrid", episodicContext: false } }))?.episodicContext).toBe(false);
  });

  it("EPISODIC_RANKING_POLICY_REPLACES_THE_PROFILE_AS_BEFORE", async () => {
    expect((await sent({ ...base, retrieval: { mode: "hybrid" } }))?.episodicContext).toBeUndefined();
  });
});
