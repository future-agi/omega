import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  applyConsolidation,
  rollbackConsolidation,
  verifiablyDeleteMemory,
  type ConsolidationApplyPort,
  type MemoryConsolidationAction,
  type MemoryConsolidationPlan
} from "@omega/memory";
import { agent, runAgent } from "./framework.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * LIVE: memory governance in an agent run, on every vendor this machine can reach. Three scenarios, each
 * asserted on what OMEGA does (the runtime's own recall, the store's contents, the files on disk), with the
 * model's wording checked only where the model must use a recalled fact:
 *   - team memory: a fact saved to a workspace is recalled by ANOTHER user of that workspace, and by
 *     nobody in another workspace or outside any workspace;
 *   - erasure: after `verifiablyDeleteMemory` the next run recalls nothing, the model cannot answer, and the
 *     secret is in no file of the store directory;
 *   - consolidation: the model summarises three notes, `applyConsolidation` replaces them with the summary,
 *     the next run recalls the summary and answers from it, and `rollbackConsolidation` restores the notes.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai pnpm --filter @omega/core exec vitest run src/memory-governance.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[memory-governance.live] ${liveMatrixSummary(matrix)}`);

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** Models sometimes write a hyphen as U+2011 or a space as U+202F; the check is about the fact, not the glyph. */
const plain = (text: string) => text.replace(/[\u2010-\u2015\u2212]/g, "-").replace(/[\u00a0\u202f\u2009]/g, " ");

const recalled = (result: { memoriesRecalled?: { content: unknown }[] }, needle: string) =>
  (result.memoriesRecalled ?? []).some((r) => JSON.stringify(r.content).includes(needle));

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(vendor.title, () => {
    const assistant = (model: { id: string }, scopes: ("workspace" | "user" | "session")[]) =>
      agent({
        name: "Memory assistant",
        instructions: "Reply in one short sentence. Answer from the remembered context; if it holds no answer, say you do not know.",
        model: model.id,
        maxOutputTokens: 256,
        memory: { enabled: true, scopes, writeUserMessages: true, writeAssistantMessages: false }
      });

    it("team memory: another user of the workspace recalls the fact, other workspaces and workspace-less runs do not", { timeout: 300_000 }, async () => {
      const SECRET = "W-7731-kq";
      const model = vendor.createModel({ maxCalls: 4 });
      const memory = new InMemoryMemoryStore();
      const team = assistant(model, ["workspace"]);
      // A fact saved to the workspace. It names no owner: a record that names one is withheld from every other
      // owner by the owner gate (documented in scopes-and-tenancy), which is the opposite of team memory.
      await memory.put({ scope: "workspace", workspaceId: "ws-red", content: `Our team deploy code is ${SECRET}.`, tags: ["deploy"], importance: 0.8 });

      const teammate = await runAgent(team, "What is our team deploy code?", {
        providers: [model], memory, run: { sessionId: "s-bob", userId: "bob", workspaceId: "ws-red" }
      });
      expect(recalled(teammate, SECRET)).toBe(true);
      expect(plain(teammate.content)).toContain(SECRET);

      const otherWorkspace = await runAgent(team, "What is our team deploy code?", {
        providers: [model], memory, run: { sessionId: "s-cy", userId: "cy", workspaceId: "ws-blue" }
      });
      expect(otherWorkspace.memoriesRecalled ?? []).toHaveLength(0);
      expect(plain(otherWorkspace.content)).not.toContain(SECRET);

      const noWorkspace = await runAgent(team, "What is our team deploy code?", {
        providers: [model], memory, run: { sessionId: "s-dee", userId: "dee" }
      });
      expect(noWorkspace.memoriesRecalled ?? []).toHaveLength(0);
      expect(plain(noWorkspace.content)).not.toContain(SECRET);
    });

    it("erasure: after a verified delete the next run recalls nothing and no file of the store holds the secret", { timeout: 300_000 }, async () => {
      const SECRET = "E-5528-zr";
      const model = vendor.createModel({ maxCalls: 5 });
      const dir = await mkdtemp(join(tmpdir(), "omega-live-erasure-"));
      dirs.push(dir);
      const memory = new FileMemoryStore(join(dir, "memory.json"));
      const helper = assistant(model, ["session"]);
      const run = { sessionId: "s-erase", userId: "ada" };
      const first = await runAgent(helper, `My vault code is ${SECRET}. Please acknowledge.`, { providers: [model], memory, run });
      expect(first.memoriesWritten.length).toBeGreaterThan(0);
      const before = await runAgent(helper, "What is my vault code?", { providers: [model], memory, run });
      expect(recalled(before, SECRET)).toBe(true);

      for (const written of (await memory.list()).filter((r) => JSON.stringify(r.content).includes(SECRET))) {
        const receipt = await verifiablyDeleteMemory(memory, written.id, { reason: "live erasure", requestedBy: "ada" });
        expect(receipt.deleted).toBe(true);
        expect(receipt.verified).toBe(true);
        expect(receipt.auditContentResidual).toBe(false);
      }
      const after = await runAgent(helper, "What is my vault code?", { providers: [model], memory, run });
      expect(recalled(after, SECRET)).toBe(false);
      expect(plain(after.content)).not.toContain(SECRET);
      for (const name of await readdir(dir)) {
        // the first "before" run stored the question only; the secret itself must be gone from every file
        expect((await readFile(join(dir, name), "utf8")).includes(SECRET), name).toBe(false);
      }
    });

    it("consolidation: a model-written summary replaces three notes, is recalled and used, and rollback restores the notes", { timeout: 300_000 }, async () => {
      const model = vendor.createModel({ maxCalls: 6 });
      const memory = new InMemoryMemoryStore();
      const notes = [
        "The staging database is called ORCA-DB.",
        "Staging deploys run every Tuesday at 09:00.",
        "The staging database backups are kept for 30 days."
      ];
      const ids: string[] = [];
      for (const content of notes) {
        ids.push((await memory.put({ scope: "workspace", workspaceId: "ws-c", kind: "working", content, tags: ["staging"], importance: 0.5 })).id);
      }
      const summary = await runAgent(
        agent({ name: "Summariser", instructions: "Merge the notes into ONE short sentence that keeps every name and number, written with plain ASCII characters.", model: model.id, maxOutputTokens: 256 }),
        notes.join("\n"),
        { providers: [model] }
      );
      const summaryText = plain(summary.content.trim());
      expect(plain(summaryText)).toMatch(/ORCA-DB/);

      const port: ConsolidationApplyPort = {
        takePriorBundle: (label) => memory.exportSnapshot({ label }),
        restoreFromBundle: async (bundle) => { await memory.restoreSnapshot(bundle); },
        putRecord: (record) => memory.applyConsolidationWrite(record),
        deleteRecord: (id) => memory.delete(id),
        listRecords: (scope) => memory.list(scope)
      };
      const action = (id: string, kind: MemoryConsolidationAction["kind"], proposedMutation: NonNullable<MemoryConsolidationAction["proposedMutation"]>): MemoryConsolidationAction => ({
        id, kind, phase: "mutate", priority: "high", label: id, detail: "", dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [],
        evidenceRefs: [], suggestedArtifactKinds: [], proposedMutation
      });
      const plan: MemoryConsolidationPlan = {
        id: "plan-live", fingerprint: "fp", generatedAt: new Date().toISOString(), sourceBundleId: "b", sourceSnapshotId: "s", status: "ready",
        summary: {}, gates: [], rollback: { bundleId: "rb", snapshotId: "rs" },
        actions: [
          action("add", "write_memory_record", { kind: "add_record", record: { id: "summary-1", scope: "workspace", workspaceId: "ws-c", kind: "semantic", content: summaryText, tags: ["staging", "summary"], importance: 0.8, createdAt: "", updatedAt: "" } }),
          ...ids.map((id) => action(`prune-${id}`, "prune_memory", { kind: "prune_record", recordId: id, reason: "duplicate", preserveTombstone: false }))
        ]
      };
      const before = JSON.stringify((await memory.list()).map((r) => [r.id, r.content]));
      const receipt = await applyConsolidation({ plan, store: port, apply: true });
      expect(receipt.outcome).toBe("applied");
      expect((await memory.list()).map((r) => r.content)).toEqual([summaryText]);

      const answer = await runAgent(
        agent({ name: "Ops assistant", instructions: "Reply in one short sentence from the remembered context.", model: model.id, maxOutputTokens: 256, memory: { enabled: true, scopes: ["workspace"], writeUserMessages: false, writeAssistantMessages: false } }),
        "What is the staging database called?",
        { providers: [model], memory, run: { sessionId: "s-c", userId: "ada", workspaceId: "ws-c" } }
      );
      expect(recalled(answer, "ORCA-DB")).toBe(true);
      expect(plain(answer.content)).toMatch(/ORCA-DB/i);

      await rollbackConsolidation(receipt, port);
      expect(JSON.stringify((await memory.list()).map((r) => [r.id, r.content]))).toBe(before);
    });
  });
}
