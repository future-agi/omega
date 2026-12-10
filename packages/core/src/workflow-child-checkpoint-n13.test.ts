// A trace sink that throws on the note a skipped child link leaves does not fail the run, and the sweep's atomicity holds
// inside a retention pass.
import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import {
  AgentWorkflowRunner, InMemoryTraceSink, OmegaRuntime,
  type AgentWorkflow, type AgentWorkflowCheckpoint
} from "./index.js";

const workflow: AgentWorkflow = {
  id: "plain", name: "Plain", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "input" } }],
  edges: [{ id: "a", source: "in", target: "out" }]
};
const UNRECORDED = "workflow.child_history.unrecorded";

/** A trace sink whose `record` throws, synchronously, on the note a skipped link leaves. */
class ThrowingSink extends InMemoryTraceSink {
  attempts = 0;
  override record(...args: Parameters<InMemoryTraceSink["record"]>): ReturnType<InMemoryTraceSink["record"]> {
    if (args[0].kind === (UNRECORDED as never)) { this.attempts += 1; throw new Error("sink is down"); }
    return super.record(...args);
  }
}

/** A trace sink whose `record` returns a rejected promise on the note a skipped link leaves. */
class RejectingSink extends InMemoryTraceSink {
  attempts = 0;
  override record(...args: Parameters<InMemoryTraceSink["record"]>): ReturnType<InMemoryTraceSink["record"]> {
    if (args[0].kind === (UNRECORDED as never)) { this.attempts += 1; return Promise.reject(new Error("sink rejected")) as ReturnType<InMemoryTraceSink["record"]>; }
    return super.record(...args);
  }
}

/** A checkpoint of a run that already held a child run under a bad item index, as an older or damaged record can. */
const withBadIndexes = (checkpoint: AgentWorkflowCheckpoint, count: number): AgentWorkflowCheckpoint => ({
  ...checkpoint,
  id: `${checkpoint.id}-old`,
  state: { ...checkpoint.state, steps: [{ nodeId: "in", childRuns: Array.from({ length: count }, (_, at) => ({ runId: `kid-${at}`, index: -1 })) }] }
}) as unknown as AgentWorkflowCheckpoint;

async function resumeWithBadLinks(trace: InMemoryTraceSink) {
  const store = new core.InMemoryWorkflowChildCheckpointStore();
  const options = { runtime: new OmegaRuntime({ trace }), childCheckpoints: store } as ConstructorParameters<typeof AgentWorkflowRunner>[0];
  const first = await new AgentWorkflowRunner(options).run(workflow, { input: "x" });
  const checkpoint = first.checkpoints[0]!;
  return new AgentWorkflowRunner(options).resume(workflow, { input: "x" }, { checkpoint, previousCheckpoints: [withBadIndexes(checkpoint, 3), checkpoint] });
}

describe("a skipped child link, seen by the runner", () => {
  it("is said once on the console and once in the trace", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const trace = new InMemoryTraceSink();
      const run = await resumeWithBadLinks(trace);
      expect(run.status).toBe("succeeded");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(trace.events.filter((event) => event.kind === (UNRECORDED as never))).toHaveLength(1);
    } finally { warn.mockRestore(); }
  });

  it("does not fail the run when the trace sink throws on the note: the run finishes and the warning is said once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const trace = new ThrowingSink();
      const run = await resumeWithBadLinks(trace);
      expect(run.status).toBe("succeeded");
      expect(trace.attempts).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });
});

describe("a skipped child link when the trace sink rejects", () => {
  it("does not fail the run, says the warning once and leaves no unhandled rejection", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const trace = new RejectingSink();
      const run = await resumeWithBadLinks(trace);
      // Let a rejection that nothing handled surface before looking.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(run.status).toBe("succeeded");
      expect(trace.attempts).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", onUnhandled); warn.mockRestore(); }
  });
});

type SweepDb = Parameters<typeof core.sweepUnreachableChildRows>[0] & { exec(sql: string): void; prepare(sql: string): { get(): { count: number } } };
const SqliteStore = core.SqliteWorkflowChildCheckpointStore as unknown as new (db: unknown) => unknown;
const sqliteModuleName = "node:sqlite";
const { DatabaseSync } = await import(sqliteModuleName) as { DatabaseSync: new (location: string) => unknown };
function failingSweepDb(): SweepDb {
  const db = new DatabaseSync(":memory:") as SweepDb;
  new SqliteStore(db);
  db.exec(`INSERT INTO omega_child_checkpoint_runs (child_run_id, workflow_id, parent_run_id, node_id, item_index, checkpoints_json) VALUES ('kid-1', 'w', 'root', 'n', NULL, '[]'), ('kid-2', 'w', 'root', 'n', NULL, '[]');
    INSERT INTO omega_child_checkpoint_links (parent_run_id, checkpoint_id, node_id, item_index, child_run_id) VALUES ('root', 'c', 'n', 0, 'kid-1'), ('root', 'c', 'n', 1, 'kid-2');
    CREATE TRIGGER stop_delete BEFORE DELETE ON omega_child_checkpoint_runs WHEN old.child_run_id = 'kid-2' BEGIN SELECT RAISE(ABORT, 'stopped'); END;`);
  return db;
}
const rowsOf = (db: SweepDb, table: string): number => Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);

describe("the sweep inside a retention pass", () => {
  it("is atomic there too: a delete that fails part-way leaves every row, and the pass's own transaction stays open", () => {
    const db = failingSweepDb();
    db.exec("BEGIN");
    expect(() => core.sweepUnreachableChildRows(db, { isRun: () => false, isNamed: () => false })).toThrow(/stopped/);
    expect(rowsOf(db, "omega_child_checkpoint_runs")).toBe(2);
    expect(rowsOf(db, "omega_child_checkpoint_links")).toBe(2);
    db.exec("COMMIT");
    expect(rowsOf(db, "omega_child_checkpoint_runs")).toBe(2);
  });

  it("says a savepoint left open when only the release fails after a rollback, by its code only", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const db = failingSweepDb();
      db.exec("BEGIN");
      const exec = db.exec.bind(db);
      db.exec = (sql: string) => {
        if (sql.startsWith("RELEASE") && (db as unknown as { __failRelease?: boolean }).__failRelease === true) throw Object.assign(new Error("busy: secret-row-value"), { code: "SQLITE_BUSY" });
        exec(sql);
      };
      (db as unknown as { __failRelease?: boolean }).__failRelease = true;
      expect(() => core.sweepUnreachableChildRows(db, { isRun: () => false, isNamed: () => false })).toThrow(/stopped/);
      expect(warn).toHaveBeenCalledTimes(1);
      const said = String(warn.mock.calls[0]![0]);
      expect(said).toContain("SQLITE_BUSY");
      expect(said).toMatch(/left open/);
      expect(said).toMatch(/restored/);
      expect(said).not.toMatch(/may be missing/);
      expect(said).not.toContain("secret-row-value");
      (db as unknown as { __failRelease?: boolean }).__failRelease = false;
      expect(rowsOf(db, "omega_child_checkpoint_runs")).toBe(2);
    } finally { warn.mockRestore(); }
  });

  it("says a rollback that fails, by its code only, and still throws the delete's own error", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const db = failingSweepDb();
      const exec = db.exec.bind(db);
      db.exec = (sql: string) => {
        if (sql.startsWith("ROLLBACK TO")) throw Object.assign(new Error("disk image is malformed: secret-row-value"), { code: "SQLITE_CORRUPT" });
        exec(sql);
      };
      expect(() => core.sweepUnreachableChildRows(db, { isRun: () => false, isNamed: () => false })).toThrow(/stopped/);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain("SQLITE_CORRUPT");
      expect(String(warn.mock.calls[0]![0])).toMatch(/may be missing/);
      expect(String(warn.mock.calls[0]![0])).not.toContain("secret-row-value");
    } finally { warn.mockRestore(); }
  });
});
