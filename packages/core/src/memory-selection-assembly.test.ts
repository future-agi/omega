import { describe, expect, it } from "vitest";

import { assembleContextPack } from "./contexts.js";
import { createAgentMemoryRecall } from "./agent-memory-recall.js";
import { functionModel } from "./testing/scripted-model.js";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import type { MemorySelectionRequest, MemorySelector } from "@omega/memory/machinery";
import type { AgentSpec } from "./types.js";

/**
 * The PRODUCT-surface half of answer-time selection's tests: an agent spec's retrieval policy must
 * reach the selection stage through `assembleContextPack` — the agent loop's recall. The stage's own
 * tests live with the selection modules in `@omega/memory`
 * (`packages/memory/src/memory-selection.test.ts`); these two were split out when
 * `assembleContextPack` returned to core with phase B of the package extraction, because they are
 * typed against core's `AgentSpec`.
 */

function scriptedSelector(reply: string): MemorySelector & {
  readonly seen: MemorySelectionRequest[];
  reply: string;
} {
  const state = {
    id: "scripted",
    seen: [] as MemorySelectionRequest[],
    reply,
    async select(request: MemorySelectionRequest) {
      state.seen.push(request);
      return { text: state.reply };
    }
  };
  return state;
}

/** ONE store per test — see the selection suite's note on why the identical store is the control. */
async function seeded(count: number, options: { readonly selector?: MemorySelector } = {}) {
  const store = new InMemoryMemoryStore(options);
  for (let index = 0; index < count; index += 1) {
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      content: `orbit note ${index} about the settlement ledger`,
      tags: [],
      importance: 0.5
    });
  }
  return store;
}

describe("answer-time selection — the PRODUCT surface", () => {
  /**
   * THE OTHER HALF OF REACHABILITY, and the half this program keeps losing.
   *
   * `memory-retrieval-policy-reachability.test.ts` proves the search path READS the field, and
   * `memory-eval-arm-reachability.test.ts` proves the eval harness can SET it. Neither says the
   * PRODUCT can reach it — and "the capability exists, the surface cannot reach it" is the exact
   * class this lane was opened to close, five times over. `assembleContextPack` is the agent loop's
   * recall; if it drops `agent.memory.retrieval`, the field ships unreachable with both other
   * reachability tests green, which is how a lag survives its own fix.
   */
  it("an agent spec's retrieval policy reaches the stage through assembleContextPack", async () => {
    const selector = scriptedSelector("");
    const memory = await seeded(30, { selector });
    const agent = {
      id: "agent_selection",
      name: "Selection Agent",
      instructions: "Answer from memory.",
      model: "echo",
      memory: {
        enabled: true,
        scopes: ["workspace"],
        topK: 4,
        retrieval: { mode: "hybrid", answerTimeSelection: true, selectionPool: 25 }
      }
    } as unknown as AgentSpec;
    const pack = await assembleContextPack({
      memory,
      agent,
      input: { input: "what happened with the settlement ledger?", workspaceId: "w" },
      context: {
        runId: "run_selection",
        traceId: "trace_selection",
        agent,
        sessionId: "session_selection",
        workspaceId: "w"
      }
    } as never);
    // The selector was actually consulted, at the pool the agent spec asked for, for the agent's topK.
    expect(selector.seen).toHaveLength(1);
    expect(selector.seen[0]?.candidates).toHaveLength(25);
    expect(selector.seen[0]?.limit).toBe(4);
    expect(pack.entries.length).toBeGreaterThan(0);
  });

  it("the SAME spec without the policy buys nothing — the switch is the field, not the wiring", async () => {
    const selector = scriptedSelector("");
    const memory = await seeded(30, { selector });
    const agent = {
      id: "agent_selection_off",
      name: "Selection Agent",
      instructions: "Answer from memory.",
      model: "echo",
      memory: { enabled: true, scopes: ["workspace"], topK: 4, retrieval: { mode: "hybrid" } }
    } as unknown as AgentSpec;
    await assembleContextPack({
      memory,
      agent,
      input: { input: "what happened with the settlement ledger?", workspaceId: "w" },
      context: {
        runId: "run_selection_off",
        traceId: "trace_selection_off",
        agent,
        sessionId: "session_selection_off",
        workspaceId: "w"
      }
    } as never);
    expect(selector.seen).toHaveLength(0);
  });

  it.each([undefined, false])("applies the one setting %s to primary and upstream recall", async (answerTimeSelection) => {
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (const agentId of ["current", "upstream"]) for (let index = 0; index < 6; index += 1) {
      await memory.put({ scope: "session", sessionId: "s", agentId,
        content: `orbit ledger ${agentId} note ${index}`, tags: [], importance: 0.5 });
    }
    const agent: AgentSpec = { id: "current", name: "current", model: "host", instructions: "Recall.",
      memory: { enabled: true, scopes: ["session"], topK: 2,
        ...(answerTimeSelection === undefined ? {} : { retrieval: { answerTimeSelection } }) } };
    const provider = functionModel({ id: "host", respond: () => "[m6] [m1]" });
    const recallMemory = createAgentMemoryRecall({ agent, provider });
    const request = { memory, agent, input: { input: "orbit ledger", metadata: { handoffFrom: ["upstream"] } },
      context: { agent, runId: "r", traceId: "t", sessionId: "s" } };
    const baseline = await assembleContextPack(request);
    const pack = await assembleContextPack({ ...request, ...(recallMemory === undefined ? {} : { recallMemory }) });
    expect(provider.calls).toBe(answerTimeSelection === false ? 0 : 2);
    if (answerTimeSelection === false) expect(pack.entries).toEqual(baseline.entries);
    else {
      expect(JSON.stringify(provider.requests[0]!.messages)).toContain("current note");
      expect(JSON.stringify(provider.requests[1]!.messages)).toContain("upstream note");
      expect(pack.entries[0]!.record.id).not.toBe(baseline.entries[0]!.record.id);
    }
  });

  it("does not create a selector without a run provider, even for an explicit opt-in", () => {
    const agent = { id: "a", name: "a", model: "host", instructions: "Recall.",
      memory: { enabled: true, scopes: ["workspace"], retrieval: { answerTimeSelection: true } } } as AgentSpec;
    expect(createAgentMemoryRecall({ agent })).toBeUndefined();
  });
});
