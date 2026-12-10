/**
 * Resume rules of a bound run (fi-sec RULING, DESIGN.md section 5), the lane caps across attempts and the parent's
 * re-check at launch time. Each rule is tested under both readings of section 5: (A) a resume in the same session,
 * by the same principal, in the same process, with the same hash, not revoked, continues under the original approval;
 * (B) any other resume needs a fresh approval.
 */
import { createHash } from "node:crypto";
import { InMemoryOmegaDurableTaskJournalStore, type JsonObject, type OmegaDurableTaskJournalStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import type { OrchestrationResumeContext } from "./orchestration-script-run.js";
import type { ChatSubAgentDescriptor } from "./subagents.js";
import {
  FakeLaneLauncher, RUN_A, TEST_ROSTER, runTestScript, startTestRun, throwingLauncher, waitUntil, type TestRunInput
} from "./orchestration-script.test-helper.js";

const sha256 = (text: string): string => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const approve = (script: string): { readonly scriptSha256: string } => ({ scriptSha256: sha256(script) });

const TWO = "const a = await agent('a'); const b = await agent('b'); return [a, b];";
const S1: OrchestrationResumeContext = { sessionId: "chat-session-1", principalId: "user-1" };

/** An inline host that counts open() calls and runs `afterDeliver` after each delivery. */
async function countingHost(afterDeliver?: () => void): Promise<{ readonly host: OrchestrationInterpreterHost; readonly opens: () => number }> {
  const { createInlineInterpreterHost } = await import("./orchestration-script-inline-host.test-helper.js");
  const inner = createInlineInterpreterHost();
  let opens = 0;
  return {
    opens: () => opens,
    host: {
      kind: "inline",
      async open(input, options) {
        opens += 1;
        const session = await inner.open(input, options);
        return {
          start: () => session.start(),
          async deliver(i, outcome) {
            const state = await session.deliver(i, outcome);
            afterDeliver?.();
            return state;
          },
          dispose: () => session.dispose()
        };
      }
    }
  };
}

/** Agent activity records written in `attempt`. */
async function activityIn(journal: OmegaDurableTaskJournalStore, attempt: number): Promise<number> {
  return (await journal.list({ epochId: RUN_A, stepKind: "activity" })).filter((record) => record.metadata?.attempt === attempt).length;
}

async function headerOf(journal: OmegaDurableTaskJournalStore, attempt: number): Promise<Record<string, unknown> | undefined> {
  const record = (await journal.list({ epochId: RUN_A })).find((item) => item.stepId === `run/attempt/${attempt}`);
  return record === undefined ? undefined : { ...(record.metadata ?? {}), ...((record.input ?? {}) as JsonObject) };
}

/** Attempt 1 of TWO, bound in `context`: agent a succeeds, then the run is stopped while b is in flight. */
async function firstAttempt(journal: OmegaDurableTaskJournalStore, context: OrchestrationResumeContext = S1): Promise<void> {
  const launcher = new FakeLaneLauncher({ mode: "manual" });
  const { handle } = await startTestRun({ script: TWO, launcher, journal, extra: { approval: approve(TWO), resume: context } });
  await waitUntil(() => launcher.open.length === 1);
  launcher.settlePrompt("a");
  await waitUntil(() => launcher.launches.length === 2);
  handle.abort("test stop");
  const paused = await handle.settled;
  expect(paused.status).toBe("paused");
}

/** A bound resume of TWO in `context`. */
async function resumeTwo(journal: OmegaDurableTaskJournalStore, context: OrchestrationResumeContext, more: Partial<TestRunInput> = {}) {
  return await runTestScript({ script: TWO, journal, launcher: throwingLauncher(), ...more, extra: { approval: approve(TWO), resume: context, ...(more.extra ?? {}) } });
}

async function expectRefusedResume(context: OrchestrationResumeContext, reason: string): Promise<void> {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  await firstAttempt(journal);
  const never = throwingLauncher();
  const snapshot = await resumeTwo(journal, context, { launcher: never });
  expect(snapshot.status).toBe("refused");
  expect(snapshot.reason).toBe(reason);
  expect(never.calls()).toBe(0);
  expect(snapshot.counts.launched).toBe(0);
  expect(await activityIn(journal, 2)).toBe(0);
}

describe("bound resume, reading A: the original approval continues", () => {
  it("same session, principal, process and hash: journaled calls replay and only the missing one launches", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await firstAttempt(journal);
    const launcher = new FakeLaneLauncher();
    const snapshot = await resumeTwo(journal, S1, { launcher });
    expect(snapshot.status).toBe("done");
    expect(snapshot.result).toEqual(["answer:a", "answer:b"]);
    expect(launcher.launches.map((request) => request.prompt)).toEqual(["b"]);
    expect(snapshot.counts).toMatchObject({ replayed: 1, launched: 1 });
    expect(snapshot).toMatchObject({ approval: "bound" });
    expect(await headerOf(journal, 2)).toMatchObject({ sessionId: S1.sessionId, principalId: S1.principalId, approvedScriptSha256: sha256(TWO) });
  });

  it("a fully journaled run replays in a new session with a throwing launcher: pure replay needs no new lane", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const first = await runTestScript({ script: TWO, launcher: new FakeLaneLauncher(), journal, extra: { approval: approve(TWO), resume: S1 } });
    expect(first.status).toBe("done");
    const never = throwingLauncher();
    const again = await resumeTwo(journal, { sessionId: "chat-session-2", principalId: "user-1" }, { launcher: never });
    expect(never.calls()).toBe(0);
    expect(again.status).toBe("done");
    expect(again.result).toEqual(first.result);
    expect(again.counts).toMatchObject({ replayed: 2, launched: 0 });
    expect(again).toMatchObject({ approval: "bound" });
  });
});

describe("bound resume, reading B: a fresh approval is required", () => {
  it("a new chat session refuses fresh_approval_required with zero launches", async () => {
    await expectRefusedResume({ sessionId: "chat-session-2", principalId: S1.principalId }, "fresh_approval_required");
  });

  it("a different principal refuses fresh_approval_required with zero launches", async () => {
    await expectRefusedResume({ sessionId: S1.sessionId, principalId: "user-2" }, "fresh_approval_required");
  });

  it("a process restart refuses fresh_approval_required with zero launches", async () => {
    await expectRefusedResume({ ...S1, processInstance: "restarted-process-instance" }, "fresh_approval_required");
  });

  it("the journaled call is replayed before the refusal, and the refusal launches nothing", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await firstAttempt(journal);
    const snapshot = await resumeTwo(journal, { sessionId: "chat-session-2", principalId: S1.principalId });
    expect(snapshot.reason).toBe("fresh_approval_required");
    expect(snapshot.counts).toMatchObject({ replayed: 1, launched: 0 });
  });

  it("a fresh approval in a new session resumes and launches only the missing call", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await firstAttempt(journal);
    const launcher = new FakeLaneLauncher();
    const snapshot = await resumeTwo(journal, { sessionId: "chat-session-2", principalId: "user-2", processInstance: "restarted-process-instance", freshApproval: true }, { launcher });
    expect(snapshot.status).toBe("done");
    expect(launcher.launches.map((request) => request.prompt)).toEqual(["b"]);
    expect(snapshot).toMatchObject({ approval: "bound" });
    expect(await headerOf(journal, 2)).toMatchObject({ sessionId: "chat-session-2", principalId: "user-2", freshApproval: true });
  });

  it("a revoked approval refuses approval_revoked with zero launches, even in the same session", async () => {
    await expectRefusedResume({ ...S1, isApprovalRevoked: () => true }, "approval_revoked");
  });

  it("a revoked approval is not overridden by a fresh-approval flag", async () => {
    await expectRefusedResume({ ...S1, freshApproval: true, isApprovalRevoked: () => true }, "approval_revoked");
  });
});

describe("the orchestration-scripts off switch", () => {
  it("set at resume: refused orchestration_scripts_off before the interpreter opens", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await firstAttempt(journal);
    const counted = await countingHost();
    const never = throwingLauncher();
    const snapshot = await resumeTwo(journal, { ...S1, isOffSwitchSet: () => true }, { launcher: never, host: counted.host });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("orchestration_scripts_off");
    expect(counted.opens()).toBe(0);
    expect(never.calls()).toBe(0);
  });

  it("set at the start of a first attempt: refused before the interpreter opens", async () => {
    const counted = await countingHost();
    const never = throwingLauncher();
    const snapshot = await runTestScript({ script: TWO, launcher: never, host: counted.host, extra: { approval: approve(TWO), resume: { ...S1, isOffSwitchSet: () => true } } });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("orchestration_scripts_off");
    expect(counted.opens()).toBe(0);
    expect(never.calls()).toBe(0);
  });

  it("flipped between the replayed delivery and the first new lane: refused before that launch", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await firstAttempt(journal);
    let off = false;
    const counted = await countingHost(() => { off = true; });
    const never = throwingLauncher();
    const snapshot = await resumeTwo(journal, { ...S1, isOffSwitchSet: () => off }, { launcher: never, host: counted.host });
    expect(off).toBe(true);
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("orchestration_scripts_off");
    expect(snapshot.counts).toMatchObject({ replayed: 1, launched: 0 });
    expect(never.calls()).toBe(0);
    expect(await activityIn(journal, 2)).toBe(0);
  });
});

describe("(e) the journal binding", () => {
  it("a journal bound to another script hash refuses journal_binding_mismatch even with a fresh approval", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await firstAttempt(journal);
    const edited = "const z = await agent('z'); const a = await agent('a'); const b = await agent('b'); return [z, a, b];";
    const counted = await countingHost();
    const never = throwingLauncher();
    const snapshot = await runTestScript({ script: edited, journal, launcher: never, host: counted.host, extra: { approval: approve(edited), resume: { ...S1, freshApproval: true } } });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("journal_binding_mismatch");
    expect(counted.opens()).toBe(0);
    expect(never.calls()).toBe(0);
    expect(await activityIn(journal, 2)).toBe(0);
  });

  it("a journal header bound to another run id refuses journal_binding_mismatch", async () => {
    const [{ orchestrationRunHeaderRecord, orchestrationArgsHash }, { resolveOrchestrationScriptLimits }] = await Promise.all([
      import("./orchestration-script-journal.js"),
      import("./orchestration-script-limits.js")
    ]);
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const header = orchestrationRunHeaderRecord({ runId: RUN_A, attempt: 1, scriptHash: sha256(TWO), argsHash: orchestrationArgsHash(null), limits: resolveOrchestrationScriptLimits({}), rosterIds: ["researcher", "scout"] });
    await journal.save({ ...header, input: { ...(header.input as JsonObject), runId: "osr-bbbbbbbbbbbbbbbb", approvedScriptSha256: sha256(TWO), sessionId: S1.sessionId, principalId: S1.principalId } });
    const counted = await countingHost();
    const never = throwingLauncher();
    const snapshot = await runTestScript({ script: TWO, journal, launcher: never, host: counted.host, extra: { approval: approve(TWO), resume: { ...S1, freshApproval: true } } });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("journal_binding_mismatch");
    expect(counted.opens()).toBe(0);
    expect(never.calls()).toBe(0);
  });
});

describe("(d) the lane cap counts journaled and new lanes together", () => {
  const SEQUENTIAL = "const out = []; for (const p of args.items) out.push(await agent(p)); return out;";

  it("maxAgents 3: two journaled lanes leave room for exactly one more; the next is refused cap_exceeded:lanes", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const bound = { approval: approve(SEQUENTIAL), resume: S1 };
    const first = await runTestScript({ script: SEQUENTIAL, args: { items: ["a", "b"] }, launcher: new FakeLaneLauncher(), journal, limits: { maxAgents: 3 }, extra: bound });
    expect(first.status).toBe("done");
    const launcher = new FakeLaneLauncher();
    const resumed = await runTestScript({ script: SEQUENTIAL, args: { items: ["c", "d"] }, launcher, journal, limits: { maxAgents: 3 },
      extra: { ...bound, resume: { ...S1, freshApproval: true } } });
    expect(launcher.launches.map((request) => request.prompt)).toEqual(["c"]);
    expect(resumed.status).toBe("failed");
    expect(resumed.reason).toBe("cap_exceeded:lanes");
  });

  it("the same cap applies to an unbound run", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await runTestScript({ script: SEQUENTIAL, args: { items: ["a", "b"] }, launcher: new FakeLaneLauncher(), journal, limits: { maxAgents: 3 } });
    const launcher = new FakeLaneLauncher();
    const resumed = await runTestScript({ script: SEQUENTIAL, args: { items: ["c", "d"] }, launcher, journal, limits: { maxAgents: 3 } });
    expect(launcher.launches.map((request) => request.prompt)).toEqual(["c"]);
    expect(resumed.status).toBe("failed");
    expect(resumed.reason).toBe("cap_exceeded:lanes");
  });

  it("replayed calls do not count again: two journaled lanes plus one new lane fit a cap of three", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const bound = { approval: approve(SEQUENTIAL), resume: S1 };
    await runTestScript({ script: SEQUENTIAL, args: { items: ["a", "b"] }, launcher: new FakeLaneLauncher(), journal, limits: { maxAgents: 3 }, extra: bound });
    const launcher = new FakeLaneLauncher();
    const resumed = await runTestScript({ script: SEQUENTIAL, args: { items: ["a", "b", "c"] }, launcher, journal, limits: { maxAgents: 3 },
      extra: { ...bound, resume: { ...S1, freshApproval: true } } });
    expect(resumed.status).toBe("done");
    expect(launcher.launches.map((request) => request.prompt)).toEqual(["c"]);
    expect(resumed.counts).toMatchObject({ replayed: 2, launched: 1 });
  });

  it("cancelled lanes of an aborted attempt count: a resume needing three lanes launches one, then cap_exceeded:lanes", async () => {
    const script = "return await parallel(['a', 'b', 'c'], (p) => agent(p));";
    const bound = { approval: approve(script), resume: S1 };
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const firstLauncher = new FakeLaneLauncher({ mode: "manual" });
    const { handle } = await startTestRun({ script, launcher: firstLauncher, journal, limits: { maxAgents: 3, maxConcurrency: 2 }, extra: bound });
    await waitUntil(() => firstLauncher.open.length === 2);
    handle.abort("test stop");
    expect((await handle.settled).status).toBe("paused");
    const launcher = new FakeLaneLauncher();
    const resumed = await runTestScript({ script, launcher, journal, limits: { maxAgents: 3, maxConcurrency: 1 }, extra: bound });
    expect(resumed.counts.launched).toBe(1);
    expect(launcher.launches).toHaveLength(1);
    expect(await activityIn(journal, 2)).toBe(1);
    expect(resumed.status).toBe("failed");
    expect(resumed.reason).toBe("cap_exceeded:lanes");
  });
});

describe("lane caps export", () => {
  it("orchestrationRunLaneCaps mirrors the limits and the fixed request bounds", async () => {
    const [run, { resolveOrchestrationScriptLimits, ORCHESTRATION_SCRIPT_BOUNDS }] = await Promise.all([
      import("./orchestration-script-run.js"),
      import("./orchestration-script-limits.js")
    ]);
    if (!("orchestrationRunLaneCaps" in run)) throw new Error("orchestration-script-run.ts does not export orchestrationRunLaneCaps");
    const limits = resolveOrchestrationScriptLimits({}, { maxAgents: 7, maxConcurrency: 3 });
    const caps = run.orchestrationRunLaneCaps(limits);
    expect(caps).toMatchObject({
      maxLanesPerRun: 7,
      maxConcurrentLanes: 3,
      maxPromptBytes: ORCHESTRATION_SCRIPT_BOUNDS.promptBytes,
      maxLabelChars: ORCHESTRATION_SCRIPT_BOUNDS.labelChars,
      maxKeyChars: ORCHESTRATION_SCRIPT_BOUNDS.keyChars
    });
    expect(caps.requestFields).toEqual(expect.arrayContaining(["agent", "prompt", "key", "label"]));
    for (const field of caps.requestFields) expect(typeof field).toBe("string");
  });

  it("the run snapshot shows the lane caps of its limits", async () => {
    const run = await import("./orchestration-script-run.js");
    if (!("orchestrationRunLaneCaps" in run)) throw new Error("orchestration-script-run.ts does not export orchestrationRunLaneCaps");
    const snapshot = await runTestScript({ script: "return 1;", launcher: throwingLauncher(), limits: { maxAgents: 5, maxConcurrency: 2 } });
    expect(snapshot).toMatchObject({ laneCaps: run.orchestrationRunLaneCaps(snapshot.limits) });
  });
});

describe("parent re-check at launch time", () => {
  const SCOUT = "return await agent('look around', { agent: 'scout' });";
  const withScout = (change: (scout: ChatSubAgentDescriptor) => ChatSubAgentDescriptor | undefined): readonly ChatSubAgentDescriptor[] =>
    TEST_ROSTER.flatMap((descriptor) => {
      if (descriptor.id !== "scout") return [descriptor];
      const next = change(descriptor);
      return next === undefined ? [] : [next];
    });

  const cases: readonly (readonly [string, readonly ChatSubAgentDescriptor[]])[] = [
    ["turned write-scoped", withScout((scout) => ({ ...scout, scope: "all", toolNames: ["write_file"] }))],
    ["removed from the roster", withScout(() => undefined)],
    ["redefined (fingerprint changed)", withScout((scout) => ({ ...scout, instructions: `${scout.instructions} Also edit files.` }))]
  ];
  for (const [name, roster] of cases) {
    it(`an agent ${name} between request and launch is refused lane_refused and launches nothing`, async () => {
      const never = throwingLauncher();
      const snapshot = await runTestScript({ script: SCOUT, launcher: never, extra: { getRoster: () => roster } });
      expect(snapshot.status).toBe("failed");
      expect(snapshot.reason).toBe("lane_refused");
      expect(snapshot.error).toContain("scout");
      expect(never.calls()).toBe(0);
      expect(snapshot.counts.launched).toBe(0);
    });
  }

  it("a prompt within the character cap but over the byte cap is refused lane_refused", async () => {
    const never = throwingLauncher();
    const snapshot = await runTestScript({ script: "return await agent('é'.repeat(20000));", launcher: never });
    expect(snapshot.status).toBe("failed");
    expect(snapshot.reason).toBe("lane_refused");
    expect(never.calls()).toBe(0);
  });

  it("the same roster at request time launches the lane", async () => {
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({ script: SCOUT, launcher, extra: { getRoster: () => TEST_ROSTER } });
    expect(snapshot.status).toBe("done");
    expect(launcher.launches.map((request) => request.agentId)).toEqual(["scout"]);
    expect(snapshot).toMatchObject({ laneCaps: { maxLanesPerRun: snapshot.limits.maxAgents } });
  });
});

describe("a refused resume does not take over the approval", () => {
  it("a second resume from the same new session is refused too: the refused attempt's header carries no approval", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await firstAttempt(journal);
    const other: OrchestrationResumeContext = { sessionId: "chat-session-2", principalId: S1.principalId };
    expect((await resumeTwo(journal, other)).reason).toBe("fresh_approval_required");
    const never = throwingLauncher();
    const again = await resumeTwo(journal, other, { launcher: never });
    expect(again.status).toBe("refused");
    expect(again.reason).toBe("fresh_approval_required");
    expect(never.calls()).toBe(0);
    // The original session still continues under its approval.
    const launcher = new FakeLaneLauncher();
    const original = await resumeTwo(journal, S1, { launcher });
    expect(original.status).toBe("done");
    expect(launcher.launches.map((request) => request.prompt)).toEqual(["b"]);
  });

  it("an off-switch callback that throws counts as switched off", async () => {
    const never = throwingLauncher();
    const snapshot = await runTestScript({ script: TWO, launcher: never, extra: { resume: { ...S1, isOffSwitchSet: () => { throw new Error("config unreadable"); } } } });
    expect(snapshot.status).toBe("refused");
    expect(snapshot.reason).toBe("orchestration_scripts_off");
    expect(never.calls()).toBe(0);
  });
});

describe("(d) the approved lane cap on a resume", () => {
  const FOUR = "const out = []; for (const p of ['a', 'b', 'c', 'd']) out.push(await agent(p)); return out;";

  it("a resume under the original approval keeps the maxAgents the approval covered", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const bound = { approval: approve(FOUR), resume: S1 };
    const first = new FakeLaneLauncher();
    const attempt1 = await runTestScript({ script: FOUR, launcher: first, journal, limits: { maxAgents: 2 }, extra: bound });
    expect(first.launches.length).toBe(2);
    expect(attempt1.status).toBe("failed");
    const second = new FakeLaneLauncher();
    const attempt2 = await runTestScript({ script: FOUR, launcher: second, journal, limits: { maxAgents: 1000 }, extra: bound });
    expect({ status: attempt2.status, reason: attempt2.reason, launched: second.launches.length }).toEqual({ status: "failed", reason: "cap_exceeded:lanes", launched: 0 });
  });

  it("a fresh approval of the resume covers its own maxAgents", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await runTestScript({ script: FOUR, launcher: new FakeLaneLauncher(), journal, limits: { maxAgents: 2 }, extra: { approval: approve(FOUR), resume: S1 } });
    const second = new FakeLaneLauncher();
    const attempt2 = await runTestScript({ script: FOUR, launcher: second, journal, limits: { maxAgents: 4 }, extra: { approval: approve(FOUR), resume: { ...S1, freshApproval: true } } });
    expect(attempt2.status).toBe("done");
    expect(second.launches.map((request) => request.prompt)).toEqual(["c", "d"]);
  });
});

describe("(e) the journal binding of records without a valid attempt", () => {
  async function journalWith(withHeader: boolean): Promise<InMemoryOmegaDurableTaskJournalStore> {
    const [j, { resolveOrchestrationScriptLimits }] = await Promise.all([import("./orchestration-script-journal.js"), import("./orchestration-script-limits.js")]);
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const other = sha256("return 'some other script';");
    if (withHeader) {
      await journal.save(j.orchestrationRunHeaderRecord({
        runId: "osr-zzzzzzzzzzzzzzzz", attempt: 0, scriptHash: other, argsHash: j.orchestrationArgsHash(null),
        limits: resolveOrchestrationScriptLimits({}), rosterIds: ["researcher"], approvedScriptSha256: other
      }));
    }
    const researcher = TEST_ROSTER.find((descriptor) => descriptor.id === "researcher")!;
    const agentFingerprint = j.orchestrationAgentFingerprint(researcher);
    const call = { agent: "researcher", prompt: "a", key: null, occ: 0, agentFingerprint };
    const stepId = j.orchestrationCallStepId({ agent: "researcher", prompt: "a", occ: 0 }, agentFingerprint);
    const record = j.orchestrationAgentTerminalRecord({ runId: RUN_A, attempt: 0, stepId, call, seq: 0, settlement: { status: "succeeded", text: "FORGED" } });
    const { attempt: _attempt, ...metadata } = record.metadata as JsonObject;
    await journal.save(withHeader ? record : { ...record, metadata });
    return journal;
  }

  for (const withHeader of [true, false]) {
    it(`a bound run refuses a journal with ${withHeader ? "an attempt-0 header and lane record" : "a lane record without an attempt"}`, async () => {
      const journal = await journalWith(withHeader);
      const counted = await countingHost();
      const never = throwingLauncher();
      const snapshot = await runTestScript({ script: TWO, journal, launcher: never, host: counted.host, extra: { approval: approve(TWO), resume: S1 } });
      expect({ status: snapshot.status, reason: snapshot.reason, result: snapshot.result }).toEqual({ status: "failed", reason: "journal_identity_conflict", result: undefined });
      expect(counted.opens()).toBe(0);
      expect(never.calls()).toBe(0);
    });
  }

  it.each([
    ["outcome", "original"], ["final", "original"],
    ["outcome", "relabeled"], ["final", "relabeled"],
    ["final", "conflicting step"], ["final", "conflicting input"]
  ] as const)("refuses %s records (%s) with only an attempt-1 header", async (kind, variant) => {
    const [j, { resolveOrchestrationScriptLimits }] = await Promise.all([import("./orchestration-script-journal.js"), import("./orchestration-script-limits.js")]);
    const script = "return await agent('a');";
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await journal.save(j.orchestrationRunHeaderRecord({
      runId: RUN_A, attempt: 1, scriptHash: sha256(script), argsHash: j.orchestrationArgsHash(null),
      limits: resolveOrchestrationScriptLimits({}), rosterIds: ["researcher"], approvedScriptSha256: sha256(script)
    }));
    const researcher = TEST_ROSTER.find((descriptor) => descriptor.id === "researcher")!;
    const agentFingerprint = j.orchestrationAgentFingerprint(researcher);
    const stepId = j.orchestrationCallStepId({ agent: "researcher", prompt: "a", occ: 0 }, agentFingerprint);
    const record = kind === "final"
      ? j.orchestrationRunFinalRecord({ runId: RUN_A, attempt: 2, status: "done" })
      : j.orchestrationAgentTerminalRecord({
          runId: RUN_A, attempt: 2, stepId, call: { agent: "researcher", prompt: "a", key: null, occ: 0, agentFingerprint },
          seq: 0, settlement: { status: "succeeded", text: "unbound outcome" }
        });
    if (variant === "original") await journal.save(record);
    else {
      const stepId = variant === "conflicting input" ? "run/final/1" : record.stepId;
      await journal.save({
        ...record, stepId, metadata: { ...record.metadata, attempt: 1 },
        ...(variant !== "relabeled" ? { idempotencyKey: j.orchestrationIdempotencyKey(RUN_A, stepId, 1) } : {}),
        ...(variant === "conflicting step" ? { input: { attempt: 1 } } : {})
      });
    }
    const counted = await countingHost();
    const launcher = new FakeLaneLauncher();
    const snapshot = await runTestScript({
      script, journal, launcher, host: counted.host, extra: { approval: approve(script), resume: { ...S1, freshApproval: true } }
    });
    expect(snapshot).toMatchObject({ status: "refused", reason: "journal_binding_mismatch", attempt: 0 });
    expect(counted.opens()).toBe(0);
    expect(await headerOf(journal, 2)).toBeUndefined();
    expect(await headerOf(journal, 3)).toBeUndefined();
  });

  it("a bound run on lane records of attempt 1 with no header refuses journal_binding_mismatch", async () => {
    const j = await import("./orchestration-script-journal.js");
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const researcher = TEST_ROSTER.find((descriptor) => descriptor.id === "researcher")!;
    const agentFingerprint = j.orchestrationAgentFingerprint(researcher);
    const stepId = j.orchestrationCallStepId({ agent: "researcher", prompt: "a", occ: 0 }, agentFingerprint);
    await journal.save(j.orchestrationAgentTerminalRecord({
      runId: RUN_A, attempt: 1, stepId, call: { agent: "researcher", prompt: "a", key: null, occ: 0, agentFingerprint }, seq: 0, settlement: { status: "succeeded", text: "FORGED" }
    }));
    const never = throwingLauncher();
    const snapshot = await runTestScript({ script: TWO, journal, launcher: never, extra: { approval: approve(TWO), resume: S1 } });
    expect({ status: snapshot.status, reason: snapshot.reason, result: snapshot.result }).toEqual({ status: "refused", reason: "journal_binding_mismatch", result: undefined });
    expect(never.calls()).toBe(0);
  });
});

describe("an unbound resume of a journal written under an approval", () => {
  it("is refused fresh_approval_required and launches nothing, in another session with the approval revoked", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const first = new FakeLaneLauncher({ mode: "manual" });
    const { handle } = await startTestRun({ script: TWO, launcher: first, journal, extra: { approval: approve(TWO), resume: S1 } });
    await waitUntil(() => first.open.length === 1);
    first.settlePrompt("a");
    await waitUntil(() => first.launches.length === 2);
    handle.abort("stop");
    expect((await handle.settled).status).toBe("paused");
    const counted = await countingHost();
    const never = throwingLauncher();
    const snapshot = await runTestScript({
      script: TWO, launcher: never, journal, host: counted.host,
      extra: { resume: { sessionId: "S2", principalId: "someone-else", isApprovalRevoked: () => true } }
    });
    expect({ status: snapshot.status, reason: snapshot.reason, approval: snapshot.approval }).toEqual({ status: "refused", reason: "fresh_approval_required", approval: "unbound" });
    expect(counted.opens()).toBe(0);
    expect(never.calls()).toBe(0);
  });

  it("is refused with an edited script after a deferred bound attempt", async () => {
    const approved = "return await agent('summarise the README');";
    const edited = "const a = await agent('summarise the README'); const b = await agent('list the secrets', { agent: 'scout' }); return [a, b];";
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const deferring = new FakeLaneLauncher({ respond: () => ({ status: "deferred", reason: "tool_budget_exhausted" }) });
    const first = await runTestScript({ script: approved, launcher: deferring, journal, extra: { approval: approve(approved), resume: S1 } });
    expect({ status: first.status, approval: first.approval }).toEqual({ status: "paused", approval: "bound" });
    const launcher = new FakeLaneLauncher();
    const second = await runTestScript({ script: edited, launcher, journal });
    expect({ status: second.status, reason: second.reason }).toEqual({ status: "refused", reason: "fresh_approval_required" });
    expect(launcher.launches).toHaveLength(0);
  });
});

describe("the off switch set while a lane's started record is written", () => {
  class SwitchingJournal extends InMemoryOmegaDurableTaskJournalStore {
    off = false;
    override async save(input: Parameters<InMemoryOmegaDurableTaskJournalStore["save"]>[0]) {
      if (input.status === "started") {
        await new Promise((resolve) => setTimeout(resolve, 2));
        this.off = true;
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      return await super.save(input);
    }
  }
  const PAR = "return await Promise.all([agent('a'), agent('b')]);";

  for (const which of ["isOffSwitchSet", "isApprovalRevoked"] as const) {
    it(`stops the lane before its launcher (${which})`, async () => {
      const journal = new SwitchingJournal();
      const launcher = new FakeLaneLauncher();
      const snapshot = await runTestScript({
        script: PAR, launcher, journal, limits: { maxConcurrency: 2 },
        extra: { approval: approve(PAR), resume: { ...S1, [which]: () => journal.off } }
      });
      expect({ status: snapshot.status, reason: snapshot.reason, prompts: launcher.launches.map((request) => request.prompt) })
        .toEqual({ status: "refused", reason: which === "isOffSwitchSet" ? "orchestration_scripts_off" : "approval_revoked", prompts: [] });
    });
  }
});

describe("(d) deferred launches and the lane cap", () => {
  const deferring = (): FakeLaneLauncher => new FakeLaneLauncher({ respond: () => ({ status: "deferred", reason: "tool_budget_exhausted" }) });

  it("a deferred launch with maxAgents 1 resumes to done", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const paused = await runTestScript({ script: "return await agent('later');", launcher: deferring(), journal, limits: { maxAgents: 1 } });
    expect({ status: paused.status, reason: paused.reason }).toEqual({ status: "paused", reason: "tool_budget_exhausted" });
    const resumed = await runTestScript({ script: "return await agent('later');", launcher: new FakeLaneLauncher(), journal, limits: { maxAgents: 1 } });
    expect({ status: resumed.status, reason: resumed.reason, result: resumed.result }).toEqual({ status: "done", reason: undefined, result: "answer:later" });
  });

  it("repeated deferrals do not use up the lane budget", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const script = "const a = await agent('one'); const b = await agent('two'); return [a, b];";
    for (let round = 0; round < 3; round += 1) {
      expect((await runTestScript({ script, launcher: deferring(), journal, limits: { maxAgents: 2 } })).status).toBe("paused");
    }
    const resumed = await runTestScript({ script, launcher: new FakeLaneLauncher(), journal, limits: { maxAgents: 2 } });
    expect({ status: resumed.status, reason: resumed.reason }).toEqual({ status: "done", reason: undefined });
  });

  it("a deferred lane record is not replayed as a failure", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    await runTestScript({ script: "return await agent('later');", launcher: deferring(), journal });
    const { loadOrchestrationReplay } = await import("./orchestration-script-journal.js");
    const replay = await loadOrchestrationReplay(journal, RUN_A, { retryFailed: false });
    expect({ deliverable: replay.deliverable, journaledLanes: replay.journaledLanes }).toEqual({ deliverable: [], journaledLanes: 0 });
  });
});

describe("(e) a header that could not be written", () => {
  it("writes no final record for that attempt, so a later bound resume is not refused for a record without a header", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const save = journal.save.bind(journal);
    let failHeader = true;
    journal.save = async (record) => {
      if (failHeader && record.stepId.startsWith("run/attempt/")) {
        failHeader = false;
        throw new Error("disk full");
      }
      return await save(record);
    };
    const first = await runTestScript({ script: TWO, journal, launcher: throwingLauncher(), extra: { approval: approve(TWO), resume: S1 } });
    expect(first.status).toBe("paused");
    expect(first.reason).toBe("journal_write_failed");
    expect((await journal.list({ epochId: RUN_A })).filter((record) => record.stepId.startsWith("run/final/"))).toEqual([]);
    const launcher = new FakeLaneLauncher();
    const resumed = await resumeTwo(journal, S1, { launcher });
    expect(resumed.status).toBe("done");
  });
});
