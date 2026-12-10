import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "../../../durable-task-journal-store.js";
import type { RunOutput } from "../../../types.js";
import { createBoundedManagedNestedAgentRuntime, type ManagedNestedAgentRunInput } from "./nested-runtime.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const input: ManagedNestedAgentRunInput = {
  agentId: "child", name: "child", instructions: "Fixture only", input: "Inspect fixture",
  toolNames: [], sessionId: "child-session"
};
const output: RunOutput = {
  id: "child-run", agentId: "child", sessionId: "child-session", content: "fixture-completed",
  messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: "child-trace"
};

describe("HR-R1 managed succeeded receipt publication", () => {
  it.each(["before", "after"])("%s publication: restart never re-executes a completed physical child", async (boundary) => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-hr-completion-"));
    dirs.push(root);
    const journalPath = path.join(root, "journal.json");
    const fileStore = new FileOmegaDurableTaskJournalStore(journalPath);
    let injected = 0;
    let executions = 0;
    const interrupted: OmegaDurableTaskJournalStore = {
      get: (key) => fileStore.get(key), list: (filter) => fileStore.list(filter),
      save: async (record) => {
        if (record.status !== "succeeded") return fileStore.save(record);
        injected += 1;
        if (boundary === "after") await fileStore.save(record);
        throw new Error(`fixture-${boundary}-completion-publication`);
      }
    };
    const runtime = (store: OmegaDurableTaskJournalStore) => createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      checkpointAuthority: { store, tenantId: "fixture-tenant", runId: "fixture-parent" },
      execute: async () => { executions += 1; return output; }
    });
    await expect(runtime(interrupted).run(input)).rejects.toMatchObject({ code: "MANAGED_NESTED_RUNTIME_RECOVERY_BLOCKED" });
    expect(injected).toBe(1);
    expect(executions).toBe(1);
    // Each attempt constructs both a fresh file reader and a fresh scheduler, not an in-memory replay.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reopened = new FileOmegaDurableTaskJournalStore(journalPath);
      const rows = await reopened.list();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe(boundary === "before" ? "started" : "succeeded");
      if (boundary === "before") {
        expect(rows[0]?.result).toBeUndefined();
        await expect(runtime(reopened).run(input)).rejects.toMatchObject({ code: "MANAGED_NESTED_RUNTIME_RECOVERY_BLOCKED" });
      } else {
        expect(rows[0]?.result).toMatchObject({ tenantId: "fixture-tenant", runId: "fixture-parent", taskId: "child-session" });
        await expect(runtime(reopened).run(input)).resolves.toEqual(output);
      }
      expect(executions).toBe(1);
    }
  });
});
