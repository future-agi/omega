import { InMemoryOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import type { OrchestrationEngineState } from "./orchestration-script-engine.js";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import type { OrchestrationLaneLauncher, OrchestrationLaneOutcome } from "./orchestration-script-lanes.js";
import {
  FakeLaneLauncher, RUN_A, RUN_B, runTestScript, startTestRun, throwingLauncher, waitUntil
} from "./orchestration-script.test-helper.js";

const FIVE = "const out = await parallel(['a', 'b', 'c', 'd', 'e'], async (p) => { const r = await agent(p); log('got ' + p); return r; }); return out;";

describe("orchestration run replay", () => {
  it("relaunching a finished run replays every agent from the journal with zero launches", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const first = await runTestScript({ script: FIVE, launcher: new FakeLaneLauncher(), journal });
    expect(first.status).toBe("done");
    expect(first.counts.launched).toBe(5);
    const never = throwingLauncher();
    const again = await runTestScript({ script: FIVE, launcher: never, journal });
    expect(never.calls()).toBe(0);
    expect(again.status).toBe("done");
    expect(again.attempt).toBe(2);
    expect(again.result).toEqual(first.result);
    expect(again.logs).toEqual(first.logs);
    expect(again.counts).toMatchObject({ launched: 0, replayed: 5 });
    expect(again.scriptChanged).toBe(false);
  });

  it("resume after an abort launches only the missing keys", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const { handle } = await startTestRun({ script: FIVE, launcher, journal });
    await waitUntil(() => launcher.open.length === 4);
    launcher.settlePrompt("a");
    launcher.settlePrompt("b");
    await waitUntil(() => launcher.launches.length === 5);
    launcher.settlePrompt("c");
    await waitUntil(() => handle.snapshot().counts.succeeded === 3);
    handle.abort("test stop");
    const paused = await handle.settled;
    expect(paused.status).toBe("paused");
    const resumeLauncher = new FakeLaneLauncher();
    const resumed = await runTestScript({ script: FIVE, launcher: resumeLauncher, journal });
    expect(resumed.status).toBe("done");
    expect(resumeLauncher.launches.map((request) => request.prompt).sort()).toEqual(["d", "e"]);
    expect(resumed.counts).toMatchObject({ replayed: 3, launched: 2 });
    expect(resumed.result).toEqual(["answer:a", "answer:b", "answer:c", "answer:d", "answer:e"]);
  });

  it("each replay reproduces its own run's completion-order history exactly", async () => {
    const script =
      "const order = [];" +
      "await parallel(['a', 'b', 'c', 'd'], async (p) => { const r = await agent(p); order.push(p); log('got ' + p); return r; });" +
      "const next = order[0] === 'd' ? await agent('first-was-d') : await agent('first-was-other');" +
      "return { order, next };";
    const originals: Record<string, { result: unknown; logs: readonly string[]; journal: OmegaDurableTaskJournalStore }> = {};
    for (const [runId, order] of [[RUN_A, ["d", "c", "b", "a"]], [RUN_B, ["b", "d", "a", "c"]]] as const) {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const launcher = new FakeLaneLauncher({ mode: "manual" });
      const { handle } = await startTestRun({ script, launcher, journal, runId });
      await waitUntil(() => launcher.open.length === 4);
      for (const prompt of order) launcher.settlePrompt(prompt);
      await waitUntil(() => launcher.open.length === 1);
      launcher.open[0]!.settle();
      const snapshot = await handle.settled;
      expect(snapshot.status).toBe("done");
      expect((snapshot.result as { order: string[] }).order).toEqual(order);
      originals[runId] = { result: snapshot.result, logs: snapshot.logs, journal };
    }
    expect(originals[RUN_A]!.result).not.toEqual(originals[RUN_B]!.result);
    for (const runId of [RUN_A, RUN_B]) {
      const never = throwingLauncher();
      const replay = await runTestScript({ script, launcher: never, journal: originals[runId]!.journal, runId });
      expect(never.calls()).toBe(0);
      expect(replay.result).toEqual(originals[runId]!.result);
      expect(replay.logs).toEqual(originals[runId]!.logs);
    }
  });

  it("an edited script still replays the old calls by content and launches only the new one", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await runTestScript({ script: "const a = await agent('one'); const b = await agent('two'); return [a, b];", launcher: new FakeLaneLauncher(), journal });
    const launcher = new FakeLaneLauncher();
    const edited = await runTestScript({
      script: "const z = await agent('zero'); const a = await agent('one'); const b = await agent('two'); return [z, a, b];",
      launcher,
      journal
    });
    expect(edited.scriptChanged).toBe(true);
    expect(launcher.launches.map((request) => request.prompt)).toEqual(["zero"]);
    expect(edited.counts).toMatchObject({ replayed: 2, launched: 1 });
    expect(edited.result).toEqual(["answer:zero", "answer:one", "answer:two"]);
  });

  it("reruns a failed agent by default and replays the failure with retryFailed false", async () => {
    const script = "try { return await agent('flaky'); } catch (error) { return 'caught:' + error.name + ':' + error.message; }";
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const failing = new FakeLaneLauncher({ respond: () => ({ status: "failed", error: "lane broke" }) });
    const first = await runTestScript({ script, launcher: failing, journal });
    expect(first.result).toBe("caught:OrchestrationAgentError:lane broke");
    const never = throwingLauncher();
    const kept = await runTestScript({ script, launcher: never, journal, retryFailed: false });
    expect(never.calls()).toBe(0);
    expect(kept.result).toBe(first.result);
    const retry = new FakeLaneLauncher();
    const rerun = await runTestScript({ script, launcher: retry, journal });
    expect(retry.launches).toHaveLength(1);
    expect(rerun.result).toBe("answer:flaky");
  });
});

describe("orchestration run caps", () => {
  it("maxConcurrency=3 with 20 items peaks at exactly 3 lanes in flight", async () => {
    const launcher = new FakeLaneLauncher({ delayMs: 5 });
    const snapshot = await runTestScript({
      script: "return (await parallel(Array.from({ length: 20 }, (_, i) => 'item ' + i), (p) => agent(p))).length;",
      launcher,
      limits: { maxConcurrency: 3 }
    });
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toBe(20);
    expect(launcher.launches).toHaveLength(20);
    expect(launcher.peak).toBe(3);
  });

  it("maxAgents=5: the sixth agent() rejects in the realm with a catchable cap error and is never launched", async () => {
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({
      script:
        "const out = [];" +
        "for (let n = 0; n < 6; n += 1) { try { out.push(await agent('q' + n)); } catch (error) { out.push(error.name + '|' + error.cap + '|' + error.message); } }" +
        "return out;",
      launcher,
      limits: { maxAgents: 5 }
    });
    expect(snapshot.status).toBe("done");
    expect(launcher.launches).toHaveLength(5);
    const last = (snapshot.result as string[])[5]!;
    expect(last).toMatch(/^OrchestrationCapError\|maxAgents\|/);
    expect(last).toContain("5");
    expect(last).toContain("OMEGA_ORCHESTRATION_SCRIPT_MAX_AGENTS");
  });

  it("the host fails a run whose realm reports more agent calls than maxAgents", async () => {
    const launcher = new FakeLaneLauncher();
    const requests = Array.from({ length: 6 }, (_, i) => ({ i, agent: "researcher", prompt: `p${i}`, occ: 0 }));
    const snapshot = await runTestScript({ script: "return 1;", launcher, limits: { maxAgents: 5 }, host: forgingHost({ status: "running", requests, logs: [] }) });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("cap_exceeded:maxAgents");
    expect(launcher.launches).toHaveLength(0);
  });

  it("maxItems=10: parallel and pipeline over 11 items throw before any launch", async () => {
    for (const call of ["parallel(new Array(11).fill('x'), (p) => agent(p))", "pipeline(new Array(11).fill('x'), (p) => agent(p))"]) {
      const launcher = new FakeLaneLauncher();
      const snapshot = await runTestScript({
        script: `try { await ${call}; return 'ran'; } catch (error) { return error.name + '|' + error.cap; }`,
        launcher,
        limits: { maxItems: 10 }
      });
      expect(snapshot.result).toBe("OrchestrationCapError|maxItems");
      expect(launcher.launches).toHaveLength(0);
    }
  });

  it("reads a lying length once, so a Proxy cannot slip past maxItems", async () => {
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({
      script:
        "let reads = 0;" +
        "const items = new Proxy(['a', 'b', 'c'], { get(target, key) { if (key === 'length') { reads += 1; return reads === 1 ? 3 : 1000; } return target[key]; } });" +
        "const out = await parallel(items, (p) => agent(p));" +
        "return [out.length, reads];",
      launcher,
      limits: { maxItems: 10 }
    });
    expect(snapshot.result).toEqual([3, 1]);
    expect(launcher.launches).toHaveLength(3);
  });

  it("an env ceiling above the hard maximum throws a RangeError naming the variable", async () => {
    await expect(runTestScript({ script: "return 1;", launcher: new FakeLaneLauncher(), env: { OMEGA_ORCHESTRATION_SCRIPT_CONCURRENCY: "64" } }))
      .rejects.toThrow(/OMEGA_ORCHESTRATION_SCRIPT_CONCURRENCY/);
  });
});

describe("orchestration run outcomes", () => {
  it("rejects an unknown or write-scoped agent in the realm and launches nothing", async () => {
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({
      script:
        "const out = [];" +
        "for (const id of ['coder', 'editor', 'nobody']) { try { await agent('x', { agent: id }); out.push('ran'); } catch (error) { out.push(error.message); } }" +
        "out.push(await agent('ok', { agent: 'scout' }));" +
        "return out;",
      launcher
    });
    expect(snapshot.result).toEqual(["agent_not_allowed:coder", "agent_not_allowed:editor", "agent_not_allowed:nobody", "answer:ok"]);
    expect(launcher.launches.map((request) => request.agentId)).toEqual(["scout"]);
  });

  it("a deferred launch pauses the run and a resume continues it", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const deferring = new FakeLaneLauncher({ respond: () => ({ status: "deferred", reason: "tool_budget_exhausted" }) });
    const paused = await runTestScript({ script: "return await agent('later');", launcher: deferring, journal });
    expect(paused.status).toBe("paused");
    expect(paused.reason).toBe("tool_budget_exhausted");
    const resumed = await runTestScript({ script: "return await agent('later');", launcher: new FakeLaneLauncher(), journal });
    expect(resumed.status).toBe("done");
    expect(resumed.result).toBe("answer:later");
  });

  it("a script that awaits a promise nothing can settle fails as script_stalled", async () => {
    const snapshot = await runTestScript({ script: "await new Promise(() => {}); return 1;", launcher: new FakeLaneLauncher() });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("script_stalled");
  });

  it("a journal save failure pauses the run without delivering the outcome", async () => {
    const inner = new InMemoryOmegaDurableTaskJournalStore();
    const journal: OmegaDurableTaskJournalStore = {
      save: async (record) => {
        if (record.stepKind === "activity" && record.status === "succeeded") throw new Error("disk full");
        return await inner.save(record);
      },
      get: (key) => inner.get(key),
      list: (filter) => inner.list(filter)
    };
    const snapshot = await runTestScript({ script: "const r = await agent('x'); log('got ' + r); return r;", launcher: new FakeLaneLauncher(), journal });
    expect(snapshot.status).toBe("paused");
    expect(snapshot.reason).toBe("journal_write_failed");
    expect(snapshot.logs).toEqual([]);
    expect(snapshot.result).toBeUndefined();
  });

  it("a script the static scan refuses never starts", async () => {
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: "await agent('x'); return Date.now();", launcher });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("script_refused");
    expect(snapshot.findings?.[0]).toMatchObject({ token: "Date", reason: "clock" });
    expect(launcher.launches).toHaveLength(0);
  });

  it("a script that throws fails with its error", async () => {
    const snapshot = await runTestScript({ script: "throw new TypeError('bad input');", launcher: new FakeLaneLauncher() });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("script_error");
    expect(snapshot.error).toBe("TypeError: bad input");
  });

  it("a syntax error is reported before anything runs", async () => {
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: "const = 1;", launcher });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("script_syntax_error");
    expect(launcher.launches).toHaveLength(0);
  });

  it("pipeline runs each item through its stages and keeps input order", async () => {
    const snapshot = await runTestScript({
      script: "return await pipeline(['a', 'b'], (p) => agent('draft ' + p), (draft, i) => agent('review ' + draft + ' #' + i));",
      launcher: new FakeLaneLauncher()
    });
    expect(snapshot.result).toEqual(["answer:review answer:draft a #0", "answer:review answer:draft b #1"]);
  });

  it("parallel rejects with the lowest failing index after every item settles", async () => {
    const launcher = new FakeLaneLauncher({ respond: (request) => request.prompt === "ok" ? { status: "succeeded", text: "fine" } : { status: "failed", error: `failed ${request.prompt}` } });
    const snapshot = await runTestScript({
      script: "try { await parallel(['ok', 'x1', 'x2'], (p) => agent(p)); return 'ran'; } catch (error) { return error.message; }",
      launcher
    });
    expect(snapshot.result).toBe("failed x1");
    expect(launcher.launches).toHaveLength(3);
  });

  it("args are exposed frozen to the script", async () => {
    const snapshot = await runTestScript({ script: "return [args.n * 2, Object.isFrozen(args), Object.isFrozen(args.list)];", args: { n: 21, list: [1] }, launcher: new FakeLaneLauncher() });
    expect(snapshot.result).toEqual([42, true, true]);
  });
});

describe("orchestration run host bookkeeping", () => {
  it("fails the run when a realm forges an occurrence number", async () => {
    const launcher = new FakeLaneLauncher();
    const requests = [{ i: 0, agent: "researcher", prompt: "same", occ: 0 }, { i: 1, agent: "researcher", prompt: "same", occ: 0 }];
    const snapshot = await runTestScript({ script: "return 1;", launcher, host: forgingHost({ status: "running", requests, logs: [] }) });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("sandbox_protocol_violation");
    expect(launcher.launches).toHaveLength(0);
  });

  it("fails the run when a realm forges a write-scoped agent request", async () => {
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: "return 1;", launcher, host: forgingHost({ status: "running", requests: [{ i: 0, agent: "coder", prompt: "edit", occ: 0 }], logs: [] }) });
    expect(snapshot.reason).toBe("sandbox_protocol_violation");
    expect(launcher.launches).toHaveLength(0);
  });

  it("fails the run when a realm skips a request index", async () => {
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: "return 1;", launcher, host: forgingHost({ status: "running", requests: [{ i: 3, agent: "researcher", prompt: "p", occ: 0 }], logs: [] }) });
    expect(snapshot.reason).toBe("sandbox_protocol_violation");
    expect(launcher.launches).toHaveLength(0);
  });

  it("an abort signal stops the run and cancels lanes in flight", async () => {
    const controller = new AbortController();
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const { handle } = await startTestRun({ script: FIVE, launcher, signal: controller.signal, runId: RUN_A });
    await waitUntil(() => launcher.open.length === 4);
    const signals = launcher.open.map((lane) => lane.signal);
    controller.abort();
    const snapshot = await handle.settled;
    expect(snapshot.status).toBe("paused");
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(launcher.launches).toHaveLength(4);
  });
});

describe("orchestration run late lanes", () => {
  it("a lane that settles after its attempt ended is not journaled as deliverable and cannot change a later replay", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const script =
      "const order = [];" +
      "const pa = agent('A').then((x) => { order.push(x); });" +
      "const pb = agent('B').then((x) => { order.push(x); }, () => { order.push('B-failed'); });" +
      "await Promise.all([pa, pb]); log(order.join(',')); return order;";
    // Attempt 1: A's lane ignores the abort (a zombie); B honours it.
    let releaseZombie: (() => void) | undefined;
    let bStarted = false;
    const zombie: OrchestrationLaneLauncher = {
      launch(request, signal) {
        if (request.prompt === "A") {
          return new Promise<OrchestrationLaneOutcome>((resolve) => {
            releaseZombie = () => resolve({ status: "succeeded", text: "A-from-attempt-1-zombie" });
          });
        }
        bStarted = true;
        return new Promise<OrchestrationLaneOutcome>((resolve) => {
          signal.addEventListener("abort", () => resolve({ status: "cancelled", error: "aborted" }), { once: true });
        });
      }
    };
    const one = await startTestRun({ script, launcher: zombie, journal });
    await waitUntil(() => releaseZombie !== undefined && bStarted);
    // Skip the stop grace with fake timers, so attempt 1 settles while its A lane is still running.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let first;
    try {
      one.handle.abort("wait_elapsed");
      await vi.advanceTimersByTimeAsync(10_000);
      first = await one.handle.settled;
    } finally {
      vi.useRealTimers();
    }
    expect(first.status).toBe("paused");

    // While the attempt-1 lane is alive the run stays locked; the zombie then settles after its attempt ended.
    const blocked = throwingLauncher();
    const refused = await runTestScript({ script, launcher: blocked, journal });
    expect(refused.reason).toBe("run_locked");
    expect(blocked.calls()).toBe(0);
    releaseZombie!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Attempt 2 runs once the attempt-1 lane has ended.
    const live = new FakeLaneLauncher({ mode: "manual" });
    const two = await startTestRun({ script, launcher: live, journal });
    await waitUntil(() => live.open.length === 2);
    live.settlePrompt("B", { status: "succeeded", text: "B-2" });
    await waitUntil(() => two.handle.snapshot().counts.succeeded === 1);
    live.settlePrompt("A", { status: "succeeded", text: "A-2" });
    const second = await two.handle.settled;
    expect(second.status).toBe("done");
    expect(second.result).toEqual(["B-2", "A-2"]);

    const terminal = (await journal.list({ stepKind: "activity" }))
      .filter((record) => (record.status === "succeeded" || record.status === "failed") && typeof record.metadata?.seq === "number");
    // The late attempt-1 settlement never becomes a deliverable record with a seq.
    expect(terminal.filter((record) => record.metadata?.attempt === 1 && record.status === "succeeded")).toEqual([]);
    const seqs = terminal.map((record) => record.metadata!.seq as number);
    expect(new Set(seqs).size).toBe(seqs.length);

    // Attempt 3 replays exactly what attempt 2 delivered.
    const never = throwingLauncher();
    const third = await runTestScript({ script, launcher: never, journal });
    expect(never.calls()).toBe(0);
    expect(third.counts.launched).toBe(0);
    expect(third.result).toEqual(second.result);
    expect(third.logs).toEqual(second.logs);
  });

  it("a lane cancelled before it started is not replayed as a failure with retryFailed false", async () => {
    const { createBackgroundLaneLauncher } = await import("./orchestration-script-lanes.js");
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const script = "try { return await agent('x'); } catch (error) { return 'caught ' + error.message; }";
    const cancelledBeforeStart = createBackgroundLaneLauncher({
      async startBackgroundTaskFromTool() { return { ok: false, id: "bg-1", status: "cancelled", reason: "cancelled_before_start" }; },
      getBackgroundTasks: () => []
    });
    await runTestScript({ script, launcher: cancelledBeforeStart, journal });
    const again = new FakeLaneLauncher();
    const relaunched = await runTestScript({ script, launcher: again, journal, retryFailed: false });
    expect(again.launches.map((request) => request.prompt)).toEqual(["x"]);
    expect(relaunched.result).toBe("answer:x");
  });
});

/** A host whose realm reports `state` after start, as a compromised child could. */
function forgingHost(state: OrchestrationEngineState): OrchestrationInterpreterHost {
  return {
    kind: "inline",
    async open() {
      return {
        async start() { return state; },
        async deliver() { return { status: "running", requests: [], logs: [] }; },
        dispose() {}
      };
    }
  };
}
