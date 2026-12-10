import { describe, expect, it } from "vitest";
import {
  InMemoryWorkflowRunStore,
  claimWaitingWorkflowRun,
  createOmega,
  defineWorkflow,
  expireDueWorkflowRuns,
  inputStep,
  outputStep,
  waitStep,
  workflowRunClaimId,
  workflowRunDisplayStatus,
  workflowRunExpiresAt,
  approvalStep,
  type AgentWorkflowRunInput,
  type WorkflowRunStore
} from "./index.js";

const mk = (ms: number | undefined) => defineWorkflow({
  name: "Reply or move on",
  steps: [
    inputStep(),
    waitStep("reply", { resumeKey: "customer-reply", ...(ms !== undefined ? { expiresAfterMs: ms, onExpire: { value: "no reply" } } : {}) }),
    outputStep("final", { input: { answer: "{{nodes.reply.value}}", expired: "{{nodes.reply.expired}}" } })
  ]
});
const quick = mk(20);
const slow = mk(3_600_000);
// Injected clocks: runs park at T0 and every sweep runs at AT, so no test waits on real time. T0 lies ahead of the
// real clock, so a resume that read the real clock would find no deadline passed.
const T0 = Date.parse("2100-01-01T00:00:00.000Z");
const AT = new Date(T0 + 60_000);
const at = { at: AT };

async function park(store: InMemoryWorkflowRunStore, workflow: typeof quick, input: string, identity: Partial<AgentWorkflowRunInput> = {}) {
  const app = createOmega();
  const run = await app.runWorkflow(workflow, input, { ...identity, now: () => T0 });
  return store.save({ workflow: workflow.workflow, input: { input, ...identity }, run });
}

function resumeVia(app = createOmega()) {
  return (record: Parameters<Parameters<typeof expireDueWorkflowRuns>[1]>[0], checkpoint: Parameters<Parameters<typeof expireDueWorkflowRuns>[1]>[1]) =>
    app.resumeWorkflow(record.workflow, record.input.input, { checkpoint, runId: record.id, now: () => AT.getTime() });
}

describe("the injected clock", () => {
  it("sets a wait's and an approval's deadline from the runner's now, and a resume on that clock takes onExpire", async () => {
    const store = new InMemoryWorkflowRunStore();
    const parked = await park(store, quick, "C-1");
    expect(workflowRunExpiresAt(parked)).toBe("2100-01-01T00:00:00.020Z");
    const gate = defineWorkflow({
      name: "Approve or move on",
      steps: [inputStep(), approvalStep("ok", { expiresAfterMs: 50, onExpire: { value: true } }), outputStep("final", { inputFrom: "nodes.ok" })]
    });
    const app = createOmega();
    const waiting = await app.runWorkflow(gate, "C-2", { now: () => T0 });
    const gated = await store.save({ workflow: gate.workflow, input: { input: "C-2" }, run: waiting });
    expect(workflowRunExpiresAt(gated)).toBe(new Date(T0 + 50).toISOString());
    const early = await app.resumeWorkflow(gate.workflow, "C-2", { checkpoint: waiting.checkpoints.at(-1)!, previousSteps: waiting.steps, now: () => T0 + 49 });
    expect(early.status).toBe("waiting");
    const late = await app.resumeWorkflow(gate.workflow, "C-2", { checkpoint: waiting.checkpoints.at(-1)!, previousSteps: waiting.steps, now: () => T0 + 50 });
    expect(late.status).toBe("succeeded");
  });
});

describe("workflowRunDisplayStatus (lazy)", () => {
  it("shows a past-deadline unmarked waiting run as expired, and a claimed one as waiting", async () => {
    const store = new InMemoryWorkflowRunStore();
    const due = await park(store, quick, "L-1");
    const claimed = await park(store, quick, "L-2");
    await claimWaitingWorkflowRun(store, claimed.id, { source: "test" });
    const later = AT;
    expect(workflowRunDisplayStatus((await store.get(due.id))!, later)).toBe("expired");
    expect(workflowRunDisplayStatus((await store.get(due.id))!, new Date(0))).toBe("waiting");
    expect(workflowRunDisplayStatus((await store.get(claimed.id))!, later)).toBe("waiting");
    expect((await store.get(due.id))!.status).toBe("waiting");
  });
});

describe("expireDueWorkflowRuns", () => {
  it("resumes a due run with onExpire and saves it succeeded", async () => {
    const store = new InMemoryWorkflowRunStore();
    const run = await park(store, quick, "E-1");
    const result = await expireDueWorkflowRuns(store, resumeVia(), at);
    expect(result).toEqual({ resumed: [{ id: run.id, status: "succeeded" }], skipped: [] });
    const stored = (await store.get(run.id))!;
    expect(stored.status).toBe("succeeded");
    expect(stored.run.output).toEqual({ answer: "no reply", expired: true });
    expect(workflowRunClaimId(stored)).toBeUndefined();
  });

  it("leaves a run that is not due alone", async () => {
    const store = new InMemoryWorkflowRunStore();
    const run = await park(store, slow, "E-2");
    let calls = 0;
    const result = await expireDueWorkflowRuns(store, async (r, c) => { calls += 1; return resumeVia()(r, c); }, at);
    expect(result).toEqual({ resumed: [], skipped: [] });
    expect(calls).toBe(0);
    expect((await store.get(run.id))!.status).toBe("waiting");
  });

  it("skips a claimed run", async () => {
    const store = new InMemoryWorkflowRunStore();
    const run = await park(store, quick, "E-3");
    await claimWaitingWorkflowRun(store, run.id, { source: "test" });
    const result = await expireDueWorkflowRuns(store, resumeVia(), at);
    expect(result.resumed).toEqual([]);
    expect(result.skipped).toEqual([{ id: run.id, reason: "claimed" }]);
  });

  it("skips a run whose checkpoint moved after the list", async () => {
    const inner = new InMemoryWorkflowRunStore();
    const run = await park(inner, quick, "E-4");
    const stale = (await inner.get(run.id))!;
    const moved = { ...stale, run: { ...stale.run, checkpoints: [...stale.run.checkpoints, { ...stale.run.checkpoints.at(-1)!, id: "checkpoint_moved" }] } };
    // list returns the old record; the stored run has since moved to another checkpoint.
    await inner.save({ workflow: moved.workflow, input: moved.input, run: moved.run, createdAt: moved.createdAt });
    const store: WorkflowRunStore = {
      save: (i) => inner.save(i), get: (id) => inner.get(id), list: async () => [stale], saveIf: inner.saveIf!.bind(inner)
    };
    const result = await expireDueWorkflowRuns(store, resumeVia(), at);
    expect(result.resumed).toEqual([]);
    expect(result.skipped).toEqual([{ id: run.id, reason: "checkpoint_changed" }]);
  });

  it("throws on a store without saveIf and resumes nothing", async () => {
    const inner = new InMemoryWorkflowRunStore();
    await park(inner, quick, "E-5");
    const plain: WorkflowRunStore = { save: (i) => inner.save(i), get: (id) => inner.get(id), list: (s) => inner.list(s) };
    let calls = 0;
    await expect(expireDueWorkflowRuns(plain, async (r, c) => { calls += 1; return resumeVia()(r, c); }, at)).rejects.toThrow(/cannot claim runs atomically/);
    expect(calls).toBe(0);
  });

  it("releases the claim when resume throws and still resumes the next run", async () => {
    const store = new InMemoryWorkflowRunStore();
    const bad = await park(store, quick, "E-6");
    const good = await park(store, quick, "E-7");
    const result = await expireDueWorkflowRuns(store, (r, c) => r.id === bad.id ? Promise.reject(new Error("boom")) : resumeVia()(r, c), at);
    expect(result.resumed).toEqual([{ id: good.id, status: "succeeded" }]);
    expect(result.skipped).toEqual([{ id: bad.id, reason: "boom" }]);
    const stored = (await store.get(bad.id))!;
    expect(stored.status).toBe("waiting");
    expect(workflowRunClaimId(stored)).toBeUndefined();
  });
});

describe("expireDueWorkflowRuns skip reasons", () => {
  it("masks a key-shaped value in the error text of a resume that throws", async () => {
    const store = new InMemoryWorkflowRunStore();
    const run = await park(store, quick, "M-1");
    const key = ["sk", "ant", "api03", "Zq7Xv2Lr9Tn4Wb8Ky1Hc6Md3Pf5Gs0Ju"].join("-");
    // A sweep time past any deadline, whatever clock parked the run: this case tests the reason text alone.
    const result = await expireDueWorkflowRuns(store, () => Promise.reject(new Error(`provider refused key ${key}`)), { at: new Date(8.64e15) });
    expect(result.resumed).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.id).toBe(run.id);
    expect(result.skipped[0]!.reason).not.toContain(key);
    expect(result.skipped[0]!.reason).toBe("provider refused key [redacted]");
  });
});

describe("expireDueWorkflowRuns known values", () => {
  it("masks a known credential value that has no key shape", async () => {
    const store = new InMemoryWorkflowRunStore();
    await park(store, quick, "M-2");
    const value = "plainvalue-Hunter2-xyz-998877";
    process.env.EXPIRY_SWEEP_TEST_API_KEY = value;
    try {
      const result = await expireDueWorkflowRuns(store, () => Promise.reject(new Error(`vendor said: bad credential ${value}`)), { at: new Date(8.64e15) });
      expect(result.skipped.map((item) => item.reason)).toEqual(["vendor said: bad credential [redacted]"]);
    } finally {
      delete process.env.EXPIRY_SWEEP_TEST_API_KEY;
    }
  });
});

describe("app.expireDueWorkflowRuns", () => {
  it("a catch-up sweep with at behind the clock gives the next wait its full time from the clock", async () => {
    const twoWaits = defineWorkflow({
      name: "Two replies",
      steps: [
        inputStep(),
        waitStep("first", { resumeKey: "first", expiresAfterMs: 3_600_000, onExpire: { value: "none" } }),
        waitStep("second", { resumeKey: "second", expiresAfterMs: 3_600_000, onExpire: { value: "none" } }),
        outputStep("final", { inputFrom: "nodes.second.value" })
      ]
    });
    const store = new InMemoryWorkflowRunStore();
    const app = createOmega();
    const before = Date.now();
    const parked = await app.runWorkflow(twoWaits, "K-1", { now: () => before - 3 * 3_600_000 });
    const saved = await store.save({ workflow: twoWaits.workflow, input: { input: "K-1" }, run: parked });
    const result = await app.expireDueWorkflowRuns(store, { at: new Date(before - 90 * 60_000) });
    expect(result.resumed).toEqual([{ id: saved.id, status: "waiting" }]);
    const deadline = Date.parse(workflowRunExpiresAt((await store.get(saved.id))!)!);
    expect(deadline).toBeGreaterThanOrEqual(before + 3_600_000);
  });


  it("resumes a due run through the app and keeps its run id", async () => {
    const store = new InMemoryWorkflowRunStore();
    const run = await park(store, quick, "A-1");
    const result = await createOmega().expireDueWorkflowRuns(store, at);
    expect(result.resumed).toEqual([{ id: run.id, status: "succeeded" }]);
    const stored = (await store.get(run.id))!;
    expect(stored.id).toBe(run.id);
    expect(stored.run.id).toBe(run.id);
    expect(stored.run.output).toEqual({ answer: "no reply", expired: true });
  });

  it("keeps the stored orgId and traceParent on the resumed run input", async () => {
    const store = new InMemoryWorkflowRunStore();
    const traceParent = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", sampled: true };
    const run = await park(store, quick, "A-2", { orgId: "org-7", userId: "user-1", traceParent });
    const app = createOmega();
    const seen: Partial<AgentWorkflowRunInput>[] = [];
    const original = app.resumeWorkflow.bind(app);
    app.resumeWorkflow = ((workflow, input, options) => { seen.push(options); return original(workflow, input, options); }) as typeof app.resumeWorkflow;
    await app.expireDueWorkflowRuns(store, at);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.orgId).toBe("org-7");
    expect(seen[0]?.userId).toBe("user-1");
    expect(seen[0]?.traceParent).toEqual(traceParent);
    const stored = (await store.get(run.id))!;
    expect(stored.input.orgId).toBe("org-7");
    expect(stored.input.traceParent).toEqual(traceParent);
  });
});
