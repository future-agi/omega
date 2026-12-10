import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { OMEGA_UNIFIED_MIND_PROTOCOL, createLocalUnifiedMind } from "./unified-mind.js";

describe("unified local mind (durable shared memory + learning + consciousness)", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-mind-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("persists memory + learning + capabilities across re-open (the durable shared layer)", async () => {
    const mind = createLocalUnifiedMind(root);
    // Agent-scoped records must carry `agentId`; the write gate refuses one without it. The learning
    // item on the next line already binds to `agent-x`, so the memory record binds to the same agent.
    await mind.memory.put({ scope: "agent", agentId: "agent-x", content: "the deliverable goes at /app/ars.R", tags: ["tb"], importance: 0.8 });
    await mind.learning.capture({ agentId: "agent-x", scope: "agent", status: "approved", content: "write the deliverable before exploring", confidence: 0.9, evidenceCount: 3, tags: ["reliability"] });
    await mind.capabilities.publish({ id: "cap:parser", goalId: "chat", name: "md-parser", payload: "PARSER", fitness: 0.9 });

    // Re-OPEN the same dir in a FRESH mind — all state must survive (durable, cross-process). This is what
    // makes shared memory + cross-run learning REAL instead of dying with the process.
    const reopened = createLocalUnifiedMind(root);
    expect((await reopened.memory.list()).some((r) => r.content.includes("ars.R"))).toBe(true);
    expect((await reopened.learning.list()).some((l) => l.content.includes("write the deliverable"))).toBe(true);
    expect((await reopened.capabilities.recall(8)).some((c) => c.name === "md-parser")).toBe(true);
  });

  it("exposes runtime-compatible memory + learning handles", () => {
    const mind = createLocalUnifiedMind(root);
    expect(typeof mind.memory.put).toBe("function");
    expect(typeof mind.memory.search).toBe("function");
    expect(typeof mind.learning.capture).toBe("function");
    expect(typeof mind.learning.list).toBe("function");
    expect(mind.protocol).toBe(OMEGA_UNIFIED_MIND_PROTOCOL);
    expect(mind.rootDir).toBe(root);
  });

  it("capability plane keeps the highest-fitness version on id collision (cross-team merge)", async () => {
    const r2 = mkdtempSync(join(tmpdir(), "omega-mind2-"));
    try {
      const mind = createLocalUnifiedMind(r2);
      await mind.capabilities.publish({ id: "c", goalId: "g", name: "x", payload: "WEAK", fitness: 0.3 });
      await mind.capabilities.publish({ id: "c", goalId: "g", name: "x", payload: "STRONG", fitness: 0.95 });
      const got = await mind.capabilities.recall(8);
      expect(got.find((c) => c.id === "c")?.payload).toBe("STRONG");
    } finally {
      rmSync(r2, { recursive: true, force: true });
    }
  });
});
