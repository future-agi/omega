import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ToolRegistry,
  defineTool,
  workflowInterrupt
} from "./index.js";
import type { OmegaDurableTaskJournalRecord } from "./durable-task-journal-store.js";
import type { JsonObject, JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunOutput } from "./workflow.js";

// A workflow tool step that pauses with workflowInterrupt() under the tool journal keeps ONE journal record for the
// step: the pause marks it, the resume claims that record once, and the resume's outcome replaces the pause. A resume
// still runs the tool again from the top. An earlier checkpoint that was already resumed is refused for a tool that
// may not repeat.

const workflow: AgentWorkflow = {
  id: "journal-pause", name: "Journal pause", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "ask", kind: "tool", config: { tool: "ask", arguments: {} } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.ask.content" } }
  ],
  edges: [
    { id: "input-ask", source: "input", target: "ask" },
    { id: "ask-final", source: "ask", target: "final" }
  ]
};

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(body: () => JsonValue, annotations?: { idempotent: boolean }) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-journal-pause-"));
  dirs.push(dir);
  const store = new FileOmegaDurableTaskJournalStore(path.join(dir, "tool-journal.json"));
  const calls: string[] = [];
  const tools = new ToolRegistry().register(defineTool({
    name: "ask", description: "Ask a person.", inputSchema: { type: "object", properties: {} },
    ...(annotations === undefined ? {} : { annotations }),
    execute() { calls.push("ran"); return body(); }
  }));
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools, journal: { store, runId: "journal-pause-run" } }) });
  return { store, calls, runner };
}

function resume(runner: AgentWorkflowRunner, run: AgentWorkflowRunOutput, resumes: JsonObject) {
  return runner.resume(workflow, { input: "go", metadata: { workflowResumes: resumes } }, { checkpoint: run.checkpoints.at(-1)! });
}

const pauseMark = (record: OmegaDurableTaskJournalRecord) => record.metadata?.workflowToolNodePause === true;

describe("a workflow tool step that pauses under the tool journal", () => {
  it("(a) one pause and resume leave exactly one record for the step, and no failed record", async () => {
    const { runner, store, calls } = await setup(() => ({ answer: workflowInterrupt("Refund?") }));
    const first = await runner.run(workflow, { input: "go" });
    expect(first.status).toBe("waiting");
    const paused = await store.list();
    expect(paused).toHaveLength(1);
    expect(pauseMark(paused[0]!)).toBe(true);
    expect(paused[0]!.error).not.toBe("Tool node threw.");
    const done = await resume(runner, first, { "ask:interrupt:0": "yes" });
    expect(done.status).toBe("succeeded");
    expect(done.output).toEqual({ answer: "yes" });
    expect(calls).toEqual(["ran", "ran"]);
    const records = await store.list();
    expect(records.map((record) => record.status)).toEqual(["succeeded"]);
    expect(paused[0]!.idempotencyKey).toBe(records[0]!.idempotencyKey);
  });

  it("(b) the pause record is claimed once: a second concurrent resume does not run the tool twice", async () => {
    const { runner, store, calls } = await setup(() => ({ answer: workflowInterrupt("Refund?") }));
    const first = await runner.run(workflow, { input: "go" });
    const settled = await Promise.allSettled([
      resume(runner, first, { "ask:interrupt:0": "yes" }),
      resume(runner, first, { "ask:interrupt:0": "yes" })
    ]);
    const succeeded = settled.filter((outcome) => outcome.status === "fulfilled" && outcome.value.status === "succeeded");
    expect(succeeded).toHaveLength(1);
    expect(calls).toEqual(["ran", "ran"]);
    const records = await store.list();
    expect(records).toHaveLength(1);
    expect(records[0]!.status).toBe("succeeded");
  });

  it("(c) two pauses in one call, resumed twice, leave one succeeded record and no failed record", async () => {
    const { runner, store, calls } = await setup(() => ({ one: workflowInterrupt("First?"), two: workflowInterrupt("Second?") }));
    const first = await runner.run(workflow, { input: "go" });
    const second = await resume(runner, first, { "ask:interrupt:0": "a" });
    expect(second.status).toBe("waiting");
    expect(await store.list()).toHaveLength(1);
    const done = await resume(runner, second, { "ask:interrupt:1": "b" });
    expect(done.status).toBe("succeeded");
    expect(done.output).toEqual({ one: "a", two: "b" });
    expect(calls).toEqual(["ran", "ran", "ran"]);
    const records = await store.list();
    expect(records.map((record) => record.status)).toEqual(["succeeded"]);
  });

  it("(d) the recorded pause state is bounded: an oversized payload is not written to the journal", async () => {
    const big = "x".repeat(2_000_000);
    const { runner, store } = await setup(() => ({ answer: workflowInterrupt({ big }) }));
    const first = await runner.run(workflow, { input: "go" });
    expect(first.status).toBe("waiting");
    const records = await store.list();
    expect(records).toHaveLength(1);
    expect(pauseMark(records[0]!)).toBe(true);
    expect(JSON.stringify(records).length).toBeLessThan(8_192);
  });

  it("an earlier checkpoint answered again after its resume paused again is refused, and the record stays one", async () => {
    const { runner, store, calls } = await setup(() => ({ one: workflowInterrupt("First?"), two: workflowInterrupt("Second?") }));
    const first = await runner.run(workflow, { input: "go" });
    const again = await resume(runner, first, { "ask:interrupt:0": "a" });
    expect(again.status).toBe("waiting");
    const repeated = await resume(runner, first, { "ask:interrupt:0": "a" });
    expect(repeated.status).toBe("failed");
    expect(JSON.stringify(repeated)).toContain("is failed; its external effect is indeterminate");
    expect(calls).toEqual(["ran", "ran"]);
    const records = await store.list();
    expect(records).toHaveLength(1);
    expect(pauseMark(records[0]!)).toBe(true);
    const done = await resume(runner, again, { "ask:interrupt:1": "b" });
    expect(done.status).toBe("succeeded");
    expect(done.output).toEqual({ one: "a", two: "b" });
    expect(calls).toEqual(["ran", "ran", "ran"]);
  });

  it("an idempotent tool resumed from an earlier checkpoint runs again and writes nothing", async () => {
    const { runner, store, calls } = await setup(() => ({ one: workflowInterrupt("First?"), two: workflowInterrupt("Second?") }), { idempotent: true });
    const first = await runner.run(workflow, { input: "go" });
    const again = await resume(runner, first, { "ask:interrupt:0": "a" });
    expect(again.status).toBe("waiting");
    const before = JSON.stringify(await store.list());
    const repeated = await resume(runner, first, { "ask:interrupt:0": "a" });
    expect(repeated.status).toBe("waiting");
    expect(calls).toEqual(["ran", "ran", "ran"]);
    expect(JSON.stringify(await store.list())).toBe(before);
  });

  it("a waiting checkpoint written without a claim id is refused on resume", async () => {
    const { runner, store, calls } = await setup(() => ({ answer: workflowInterrupt("Refund?") }));
    const first = await runner.run(workflow, { input: "go" });
    const legacy = structuredClone(first);
    const strip = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(strip);
      else if (value !== null && typeof value === "object") {
        delete (value as Record<string, unknown>).journalClaimId;
        Object.values(value).forEach(strip);
      }
    };
    strip(legacy.checkpoints);
    const refused = await resume(runner, legacy, { "ask:interrupt:0": "yes" });
    expect(refused.status).toBe("failed");
    expect(JSON.stringify(refused)).toContain("is failed; its external effect is indeterminate");
    expect(calls).toEqual(["ran"]);
    expect(await store.list()).toHaveLength(1);
  });

  it("a paused checkpoint written before the journal port resumes in a new journal slot and runs the step", async () => {
    const { runner, store, calls } = await setup(() => ({ answer: workflowInterrupt("Refund?") }));
    const first = await runner.run(workflow, { input: "go" });
    expect(first.status).toBe("waiting");
    const [paused] = await store.list();
    // A pre-port pause carries no journal slot and no claim id on its waiting record.
    const legacy = structuredClone(first);
    const strip = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(strip);
      else if (value !== null && typeof value === "object") {
        for (const key of ["journalSuperstep", "journalAttempt", "journalClaimId"]) delete (value as Record<string, unknown>)[key];
        Object.values(value).forEach(strip);
      }
    };
    strip(legacy.checkpoints);
    expect(JSON.stringify(legacy.checkpoints)).not.toMatch(/journalSuperstep|journalAttempt|journalClaimId/);
    const done = await resume(runner, legacy, { "ask:interrupt:0": "yes" });
    expect(done.status).toBe("succeeded");
    expect(done.output).toEqual({ answer: "yes" });
    expect(calls).toEqual(["ran", "ran"]);
    const records = await store.list();
    expect(records).toHaveLength(2);
    // The resume claims a slot of its own; the earlier pause record is left as it was.
    const claimed = records.find((record) => record.idempotencyKey !== paused!.idempotencyKey)!;
    expect(claimed.status).toBe("succeeded");
    expect(claimed.metadata?.journalReclaimOf).toBeUndefined();
    expect(records.find((record) => record.idempotencyKey === paused!.idempotencyKey)).toEqual(paused);
  });

  it("(e) a tool step that completes normally still replays from the journal on a second run", async () => {
    const { runner, calls } = await setup(() => "sent");
    const first = await runner.run(workflow, { input: "go" });
    expect(first.status).toBe("succeeded");
    const before = first.checkpoints.find((checkpoint) => checkpoint.nextNodeIds.includes("ask"))!;
    const again = await runner.resume(workflow, { input: "go" }, { checkpoint: before });
    expect(again.status).toBe("succeeded");
    expect(again.output).toBe("sent");
    expect(calls).toEqual(["ran"]);
  });
});
