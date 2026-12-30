import { describe, expect, it } from "vitest";
import { WorkplaceRunbookMemory } from "./workplace-runbook-memory.js";

describe("WorkplaceRunbookMemory", () => {
  it("ranks cards with hybrid dense + lexical scoring and supports fast vs accurate modes", async () => {
    const embed = async (text: string): Promise<readonly number[]> => {
      const t = text.toLowerCase();
      return [
        t.includes("deploy") || t.includes("rollback") ? 1 : 0,
        t.includes("invoice") || t.includes("billing") ? 1 : 0,
      ];
    };
    let clock = 1_000;
    const memory = new WorkplaceRunbookMemory({
      embedder: { embed, embedMany: async (texts) => Promise.all(texts.map(embed)) },
      synthesizer: ({ query, hits }) => `SYNTH(${query}): ${hits.map((h) => h.card.id).join(",")}`,
      now: () => (clock += 10),
    });

    await memory.upsertMany([
      {
        id: "rb-deploy",
        title: "Staging Rollback Procedure",
        domain: "ops",
        procedure: "Run deploy rollback script and verify health endpoint.",
        gotchas: ["Never skip database migration check"],
        tags: ["deploy", "rollback"],
      },
      {
        id: "rb-billing",
        title: "Monthly Invoice Reconciliation",
        domain: "finance",
        procedure: "Export ledger CSV and compare against billing portal.",
        tags: ["invoice", "billing"],
      },
    ]);

    expect(memory.size()).toBe(2);

    const fastRes = await memory.query("how to rollback a failed deploy", { mode: "fast", topK: 1 });
    expect(fastRes.mode).toBe("fast");
    expect(fastRes.hits[0]?.card.id).toBe("rb-deploy");
    expect(fastRes.answer).toContain("Staging Rollback Procedure");
    expect(fastRes.answer).toContain("Never skip database migration check");

    const accRes = await memory.query("billing invoice check", { mode: "accurate", topK: 2 });
    expect(accRes.mode).toBe("accurate");
    expect(accRes.hits[0]?.card.id).toBe("rb-billing");
    expect(accRes.answer).toBe("SYNTH(billing invoice check): rb-billing,rb-deploy");
  });
});
