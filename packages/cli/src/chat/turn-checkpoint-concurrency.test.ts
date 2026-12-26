import { memoryFolderRefused } from "../memory-file-problem.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileMemoryStore, InMemoryDurableRunStore, type MemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { checkpointCompletedTurn } from "./turn-checkpoint.js";
import { renderSuccessfulTurnOutput } from "./turn-output.js";
import { restoreTranscript } from "./session-controls.js";

const TEST_AGENT = { id: "agent-1", name: "Test Agent", model: "mock", instructions: "Be helpful." };

describe("checkpointCompletedTurn concurrency and busy-project resilience", () => {
  it("persists all concurrent shared-project turns without silent loss", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-mem-conc-"));
    try {
      const storePath = path.join(dir, "chat-memory.json");
      const sessionStore = new InMemoryDurableRunStore();
      const count = 20;
      const results = await Promise.all(
        Array.from({ length: count }, async (_, i) => {
          const memory = new FileMemoryStore(storePath);
          const sessionRecord = await sessionStore.create({
            agent: TEST_AGENT,
            input: { input: `turn-${i}`, sessionId: `sess-${i}`, workspaceId: "proj-shared" },
            metadata: { chatSessionId: `sess-${i}` }
          });
          return checkpointCompletedTurn({
            history: [],
            sessionStore,
            sessionRecordId: sessionRecord.id,
            memory,
            agentId: "agent-1",
            projectId: "proj-shared",
            sessionId: `sess-${i}`,
            runId: `run-${i}`,
            transcriptUserContent: `Team note: tag-${i} is VALUE_${i}`,
            userInputForMemory: `Team note: tag-${i} is VALUE_${i}`,
            assistantContent: `Ack ${i}`
          });
        })
      );
      expect(results.every((r) => r.memoryRecorded && r.sessionWarning === undefined)).toBe(true);
      for (let i = 0; i < count; i += 1) {
        const savedSession = (await sessionStore.list()).find((rec) => rec.input.sessionId === `sess-${i}`);
        expect(savedSession).toBeDefined();
        const restored = restoreTranscript(savedSession!);
        expect(restored.some((m) => m.role === "user" && m.content === `Team note: tag-${i} is VALUE_${i}`)).toBe(true);
        expect(restored.some((m) => m.role === "assistant" && m.content === `Ack ${i}`)).toBe(true);
      }
      const reader = new FileMemoryStore(storePath);
      const records = await reader.list("workspace");
      const contents = new Set(records.map((r) => r.content));
      for (let i = 0; i < count; i += 1) {
        expect(contents.has(`Team note: tag-${i} is VALUE_${i}`)).toBe(true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries transient MEMORY_LOCK_TIMEOUT and surfaces a warning when persistently busy", async () => {
    const sessionStore = new InMemoryDurableRunStore();
    const rec1 = await sessionStore.create({
      agent: TEST_AGENT,
      input: { input: "hi", sessionId: "s1", workspaceId: "proj" },
      metadata: { chatSessionId: "s1" }
    });
    let attempts = 0;
    const flakyMemory = {
      put: async (entry: Parameters<MemoryStore["put"]>[0]) => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error("busy"), { code: "MEMORY_LOCK_TIMEOUT" });
        }
        return {
          ...entry,
          id: "mem-1",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
      },
      list: async () => [],
      delete: async () => false,
      search: async () => []
    } as unknown as MemoryStore;

    const ok = await checkpointCompletedTurn({
      history: [],
      sessionStore,
      sessionRecordId: rec1.id,
      memory: flakyMemory,
      agentId: "agent-1",
      projectId: "proj",
      sessionId: "s1",
      runId: "r1",
      transcriptUserContent: "fact 1",
      userInputForMemory: "fact 1",
      assistantContent: "ok"
    });
    expect(ok.memoryRecorded).toBe(true);
    expect(ok.memoryWarning).toBeUndefined();
    expect(attempts).toBe(3);

    const rec2 = await sessionStore.create({
      agent: TEST_AGENT,
      input: { input: "hi", sessionId: "s2", workspaceId: "proj" },
      metadata: { chatSessionId: "s2" }
    });
    const busyMemory = {
      put: async () => {
        throw Object.assign(new Error("busy"), { code: "MEMORY_LOCK_TIMEOUT" });
      },
      list: async () => [],
      delete: async () => false,
      search: async () => []
    } as unknown as MemoryStore;

    const failed = await checkpointCompletedTurn({
      history: [],
      sessionStore,
      sessionRecordId: rec2.id,
      memory: busyMemory,
      agentId: "agent-1",
      projectId: "proj",
      sessionId: "s2",
      runId: "r2",
      transcriptUserContent: "fact 2",
      userInputForMemory: "fact 2",
      assistantContent: "ok"
    });
    expect(failed.memoryRecorded).toBe(false);
    expect(failed.memoryWarning).toBe("not saved to project memory: the project is busy");
  });

  it("does not call the project busy when Omega may not write in the folder of the memory file", async () => {
    const message = "EACCES: permission denied, symlink 'owner' -> '/p/.omega/chat-memory.json.selection-dispatch.lock'";
    const memory = {
      put: async () => { throw Object.assign(new Error(message), { code: "EACCES" }); },
      list: async () => [], delete: async () => false, search: async () => []
    } as unknown as MemoryStore;
    const sessionStore = new InMemoryDurableRunStore();
    const record = await sessionStore.create({ agent: TEST_AGENT, input: { input: "hi", sessionId: "s3", workspaceId: "proj" }, metadata: { chatSessionId: "s3" } });
    const saved = await checkpointCompletedTurn({
      history: [], sessionStore, sessionRecordId: record.id, memory, agentId: "agent-1", projectId: "proj", sessionId: "s3", runId: "r3",
      transcriptUserContent: "fact 3", userInputForMemory: "fact 3", assistantContent: "ok"
    });
    expect(saved.memoryWarning).toBe("not saved to project memory: its folder is not writable");
    // Only a lease that cannot be made says that; one that cannot be removed again comes after a finished save.
    expect(memoryFolderRefused("EPERM: operation not permitted, unlink 'C:\\p\\chat-memory.json.selection-dispatch.lock'")).toBe(false);
  });

  it("retries transient session-store lock timeouts and reports a warning when session copy cannot be saved", async () => {
    const baseStore = new InMemoryDurableRunStore();
    const rec1 = await baseStore.create({
      agent: TEST_AGENT,
      input: { input: "hi", sessionId: "s-retry", workspaceId: "proj" },
      metadata: { chatSessionId: "s-retry" }
    });
    let sessionAttempts = 0;
    const flakySessionStore = {
      ...baseStore,
      update: async (id: string, patch: Parameters<typeof baseStore.update>[1]) => {
        sessionAttempts += 1;
        if (sessionAttempts < 3) {
          throw new Error("Timed out acquiring chat session store v2 lock");
        }
        return baseStore.update(id, patch);
      }
    } as unknown as typeof baseStore;
    const memory = {
      put: async (entry: Parameters<MemoryStore["put"]>[0]) => ({ ...entry, id: "m-1", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
      list: async () => [],
      delete: async () => false,
      search: async () => []
    } as unknown as MemoryStore;

    const ok = await checkpointCompletedTurn({
      history: [],
      sessionStore: flakySessionStore,
      sessionRecordId: rec1.id,
      memory,
      agentId: "agent-1",
      projectId: "proj",
      sessionId: "s-retry",
      runId: "r-retry",
      transcriptUserContent: "session fact 1",
      userInputForMemory: "session fact 1",
      assistantContent: "ok 1"
    });
    expect(ok.sessionWarning).toBeUndefined();
    expect(sessionAttempts).toBe(3);

    const busySessionStore = {
      ...baseStore,
      update: async () => {
        throw new Error("Timed out acquiring chat session store v2 lock");
      }
    } as unknown as typeof baseStore;
    const failed = await checkpointCompletedTurn({
      history: [],
      sessionStore: busySessionStore,
      sessionRecordId: rec1.id,
      memory,
      agentId: "agent-1",
      projectId: "proj",
      sessionId: "s-busy",
      runId: "r-busy",
      transcriptUserContent: "session fact 2",
      userInputForMemory: "session fact 2",
      assistantContent: "ok 2"
    });
    expect(failed.sessionWarning).toBe("not saved to session transcript: the session store is busy");

    let textOut = "";
    let jsonOut = "";
    const mockRun = { id: "r-busy", traceId: "t-1", status: "completed", content: "ok 2", messages: [], toolResults: [], memoriesWritten: [], memoriesRecalled: [] } as any;
    const baseRender = {
      isTty: false,
      turnRich: false,
      turnLiveStream: false,
      streamed: "",
      turn: 1,
      line: "session fact 2",
      events: [],
      content: "ok 2",
      run: mockRun,
      toolCalls: [],
      attempt: 1,
      sessionCost: { priced: false, usd: 0 },
      sessionWarning: failed.sessionWarning
    } as any;
    renderSuccessfulTurnOutput({ ...baseRender, json: false, io: { stdout: { write: (chunk: string) => { textOut += chunk; } } } as any });
    expect(textOut).toContain("not saved to session transcript");
    renderSuccessfulTurnOutput({ ...baseRender, json: true, io: { stdout: { write: (chunk: string) => { jsonOut += chunk; } } } as any });
    expect(JSON.parse(jsonOut).sessionWarning).toMatch(/not saved to session transcript/i);

    let traceJsonOut = "";
    renderSuccessfulTurnOutput({
      ...baseRender,
      sessionWarning: undefined,
      traceEvents: [{ id: "e-1", traceId: "t-1", runId: "r-busy", timestamp: new Date().toISOString(), kind: "memory.write.failed", data: { scope: "session", error: "MEMORY_LOCK_TIMEOUT" } }],
      json: true,
      io: { stdout: { write: (chunk: string) => { traceJsonOut += chunk; } } } as any
    });
    expect(JSON.parse(traceJsonOut).sessionWarning).toMatch(/not saved to session memory/i);
    let folderJsonOut = "";
    renderSuccessfulTurnOutput({
      ...baseRender,
      sessionWarning: undefined,
      traceEvents: [{ id: "e-1", traceId: "t-1", runId: "r-busy", timestamp: new Date().toISOString(), kind: "memory.write.failed", data: { scope: "session", error: "EPERM: operation not permitted, symlink 'owner' -> 'C:\\p\\.omega\\chat-memory.json.selection-dispatch.lock'" } }],
      json: true,
      io: { stdout: { write: (chunk: string) => { folderJsonOut += chunk; } } } as any
    });
    expect(JSON.parse(folderJsonOut).sessionWarning).toBe("not saved to session memory: its folder is not writable");

    // An incognito chat refuses the run's memory writes on purpose: that is not a failure to report.
    let incognitoTextOut = "";
    renderSuccessfulTurnOutput({
      ...baseRender,
      sessionWarning: undefined,
      incognito: true,
      traceEvents: ["session", "workspace"].map((scope) => ({ id: `e-${scope}`, traceId: "t-1", runId: "r-busy", timestamp: new Date().toISOString(), kind: "memory.write.failed", data: { scope, error: "writes are disabled" } })),
      json: false,
      io: { stdout: { write: (chunk: string) => { incognitoTextOut += chunk; } } } as any
    });
    expect(incognitoTextOut).toContain("ok 2");
    expect(incognitoTextOut).not.toContain("not saved to");

    // A failed maintenance sweep or session digest is housekeeping, not this turn's write: no "not saved" line.
    const housekeeping = [
      { id: "e-2", traceId: "t-1", runId: "r-busy", timestamp: new Date().toISOString(), kind: "memory.write.failed", data: { operation: "maintenance", error: "Timed out waiting for the memory dispatch lease" } },
      { id: "e-3", traceId: "t-1", runId: "r-busy", timestamp: new Date().toISOString(), kind: "memory.write.failed", data: { operation: "session-digest", error: "write failed" } }
    ];
    let housekeepingJsonOut = "";
    renderSuccessfulTurnOutput({
      ...baseRender,
      sessionWarning: undefined,
      traceEvents: housekeeping,
      json: true,
      io: { stdout: { write: (chunk: string) => { housekeepingJsonOut += chunk; } } } as any
    });
    const housekeepingRecord = JSON.parse(housekeepingJsonOut);
    expect(housekeepingRecord.memoryWarning).toBeUndefined();
    expect(housekeepingRecord.sessionWarning).toBeUndefined();
    let housekeepingTextOut = "";
    renderSuccessfulTurnOutput({
      ...baseRender,
      sessionWarning: undefined,
      traceEvents: housekeeping,
      json: false,
      io: { stdout: { write: (chunk: string) => { housekeepingTextOut += chunk; } } } as any
    });
    expect(housekeepingTextOut).not.toContain("not saved to");
  });
});
