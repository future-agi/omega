import { describe, expect, it } from "vitest";
import { assembleContextPack } from "./contexts.js";
import {
  createModelSessionDigester,
  InMemoryMemoryStore,
  renderContextPack,
  writeSessionDigests,
  type BarMemDiagnostics
} from "@omega/memory";

describe("BAR-Mem integration in assembleContextPack (opt-in, default-OFF)", () => {
  it("stays byte-identical when reconstructive is omitted or false, and activates Episodic Buffer when enabled", async () => {
    const store = new InMemoryMemoryStore({ ingestSeq: true, lexicalWhenUnembedded: true });
    const ownerId = "owner-barmem";
    const agentId = "agent-barmem";
    const sessionId = "thread-barmem";
    const identity = { ownerId, agentId, sessionId };

    await store.put({
      scope: "session",
      ownerId,
      agentId,
      sessionId,
      kind: "episodic",
      content: "I switched to a gluten-free diet on 2026-01-12 and I love trail running with my border collie.",
      tags: ["conversation"],
      importance: 0.4,
      metadata: { turnRole: "user", source: { sessionId: "s1", speaker: ownerId, role: "user", timestamp: "2026-01-12T10:00:00.000Z", index: 1 } }
    });
    await store.put({
      scope: "session",
      ownerId,
      agentId,
      sessionId,
      kind: "episodic",
      content: "I signed up for the Coastal 10K on 2026-03-01.",
      tags: ["conversation"],
      importance: 0.4,
      metadata: { turnRole: "user", source: { sessionId: "s2", speaker: ownerId, role: "user", timestamp: "2026-02-20T10:00:00.000Z", index: 2 } }
    });

    const digester = createModelSessionDigester({
      complete: (prompt) => prompt.includes("gluten-free")
        ? "[1] User switched to a gluten-free diet on 2026-01-12 and loves trail running with their border collie."
        : "[1] User signed up for the Coastal 10K on 2026-03-01."
    });
    await writeSessionDigests(store, { sessionId: "s1", identity, digester });
    await writeSessionDigests(store, { sessionId: "s2", identity, digester });

    const agent = {
      id: agentId,
      name: "BAR-Mem Agent",
      instructions: "",
      model: "held-fixed",
      memory: { enabled: true, scopes: ["session" as const], contextBudget: 16000 }
    };
    const context = { runId: "r1", traceId: "t1", agent, sessionId, agentId };

    const packDefault = await assembleContextPack({
      memory: store,
      agent,
      input: { input: "Can you plan a post-race lunch menu for me?", userId: ownerId },
      context,
      options: {
        currentDate: "2026-03-10",
        observationalMemory: { enabled: true, factResolve: false, sessionDigestMode: "always" }
      }
    });
    const packFalse = await assembleContextPack({
      memory: store,
      agent,
      input: { input: "Can you plan a post-race lunch menu for me?", userId: ownerId },
      context,
      options: {
        currentDate: "2026-03-10",
        observationalMemory: { enabled: true, factResolve: false, sessionDigestMode: "always", reconstructive: false }
      }
    });
    expect(renderContextPack(packFalse)).toBe(renderContextPack(packDefault));

    let capturedDiag: BarMemDiagnostics | undefined;
    const packBarMem = await assembleContextPack({
      memory: store,
      agent,
      input: { input: "Can you plan a post-race lunch menu for me?", userId: ownerId },
      context,
      options: {
        currentDate: "2026-03-10",
        observationalMemory: {
          enabled: true,
          factResolve: false,
          sessionDigestMode: "always",
          reconstructive: {
            enabled: true,
            onDiagnostics: (d) => { capturedDiag = d; }
          }
        }
      }
    });
    const renderedBarMem = renderContextPack(packBarMem);
    expect(renderedBarMem).toContain("Consolidated participant profile");
    expect(renderedBarMem).toContain("gluten-free");
    expect(renderedBarMem).toContain("Reconstructed verbatim evidence");
    expect(renderedBarMem).toContain("Personalization & preference contract");
    expect(packBarMem.answerPolicy).not.toContain("say exactly: not in memory.");
    expect(capturedDiag?.gateMode).toBe("preference");

    // Verify temporal query renders Bitemporal Chronology & Calendar Arithmetic Table
    const packTemporal = await assembleContextPack({
      memory: store,
      agent,
      input: { input: "How many days elapsed between when I went gluten-free and the Coastal 10K?", userId: ownerId },
      context,
      options: {
        currentDate: "2026-03-10",
        observationalMemory: { enabled: true, factResolve: false, sessionDigestMode: "always", reconstructive: true }
      }
    });
    const renderedTemporal = renderContextPack(packTemporal);
    expect(renderedTemporal).toContain("Bitemporal chronology & verified calendar arithmetic");
    expect(renderedTemporal).toContain("48 days");
  });
});
