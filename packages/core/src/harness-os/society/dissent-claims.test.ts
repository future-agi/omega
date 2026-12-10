import { describe, expect, it } from "vitest";
import { BLOCKING_DISSENT_SEVERITIES, createDissentRegister, normalizeClaimTokens } from "./dissent.js";
import { createModelWideResearchWorker, runWideResearch } from "../wide-research/wide-research.js";

describe("claim normalization and blocking severities", () => {
  it("lowercases, strips punctuation, keeps + and digits, and drops stopwords", () => {
    expect(normalizeClaimTokens("The C++ build IS broken, on node-22!")).toEqual(["c++", "build", "broken", "node", "22"]);
    expect(normalizeClaimTokens("  the, and; of ")).toEqual([]);
  });

  it("only objections and veto-requests block synthesis; a note does not", () => {
    expect([...BLOCKING_DISSENT_SEVERITIES].sort()).toEqual(["objection", "veto-request"]);
    expect(BLOCKING_DISSENT_SEVERITIES.has("note" as never)).toBe(false);
  });

  it("two dissents with differently worded claims pair as a contradiction when the shared tokens are enough and the grounds differ", () => {
    const register = createDissentRegister({ societyId: "claims" });
    register.raise({ raisedBy: { id: "a", kind: "agent", status: "stopped" }, targetClaim: "The index speeds up checkout queries", grounds: "benchmarks show a large win", severity: "objection" });
    register.raise({ raisedBy: { id: "b", kind: "agent", status: "stopped" }, targetClaim: "index speeds checkout queries up", grounds: "profiling shows lock contention instead", severity: "objection" });
    expect(register.contradictions()).toHaveLength(1);
    register.raise({ raisedBy: { id: "c", kind: "agent", status: "stopped" }, targetClaim: "unrelated statement about logging", grounds: "other", severity: "note" });
    expect(register.contradictions()).toHaveLength(1);
  });
});

describe("createModelWideResearchWorker", () => {
  it("asks the model once per item with the instruction and the item, and returns its text", async () => {
    const seen: string[] = [];
    const provider = {
      id: "wide",
      supports: ["text" as const],
      async generate(request: { messages: { content: unknown }[]; signal?: AbortSignal }) {
        seen.push(String(request.messages[0]!.content));
        return { content: [{ type: "text" as const, text: `answer for ${String(request.messages[0]!.content).split("Item: ")[1]}` }] };
      }
    };
    const worker = createModelWideResearchWorker({ provider, agent: { id: "w", name: "w", instructions: "", model: "wide" }, instruction: "Find the capital." });
    expect(await worker("France")).toBe("answer for France");
    expect(seen).toEqual(["Find the capital.\n\nItem: France"]);
    const results = await runWideResearch({ items: ["Peru", "Chad"], worker, concurrency: 2 } as never);
    expect(JSON.stringify(results)).toContain("answer for Peru");
    expect(JSON.stringify(results)).toContain("answer for Chad");
  });

  it("passes the abort signal through, and a failing item does not sink the others", async () => {
    const controller = new AbortController();
    let signalSeen: AbortSignal | undefined;
    const provider = {
      id: "wide",
      supports: ["text" as const],
      async generate(request: { messages: { content: unknown }[]; signal?: AbortSignal }) {
        signalSeen = request.signal;
        if (String(request.messages[0]!.content).endsWith("bad")) throw new Error("model said no");
        return { content: "fine" };
      }
    };
    const worker = createModelWideResearchWorker({ provider, agent: { id: "w", name: "w", instructions: "", model: "wide" }, instruction: "x", signal: controller.signal });
    await expect(worker("bad")).rejects.toThrow("model said no");
    expect(signalSeen).toBe(controller.signal);
    expect(await worker("good")).toBe("fine");
  });
});
