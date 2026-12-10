// Keyless test for cookbook 52. Run: node --test examples/cookbook/52-supervise-cli-subagents/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { CommandSubagentRunner, LocalSandbox, compareSubagentSessionReplays, createSubagentSessionReplay } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { REVIEWER_CLI, cliReviewSessions, omega, recoverCrashedWorker, reviewOnce, reviewerProfile, superviseReviews } from "./index.mjs";

// No model is involved, but keep the convention: keyless even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const TASK = "diff: add retry to upload()\n+ // TODO add backoff";

let supervised;
let cli;
let recovery;
before(() => {
  cli = cliReviewSessions();
  recovery = recoverCrashedWorker();
});
before(async () => {
  supervised = await superviseReviews();
});

test("runner: the task arrives on stdin, the result carries evidence, and the parent's secrets stay out", async () => {
  process.env.FAKE_API_KEY = "sk-in-the-parent-shell";
  try {
    const { result, events } = await reviewOnce({ task: TASK });
    assert.equal(result.status, "succeeded");
    assert.equal(result.exitCode, 0);
    assert.equal(
      result.stdout,
      "REVIEW diff: add retry to upload()\n- unresolved TODO\nVERDICT changes-requested\nstyle: terse\nparent secret visible: no\n"
    );
    assert.deepEqual(result.evidence.commandLine, [process.execPath, REVIEWER_CLI]);
    assert.equal(result.evidence.taskPreview, TASK);
    assert.equal(result.evidence.sandboxMode, "local");
    assert.deepEqual(events.map((event) => event.kind), [
      "agent.task.delegated",
      "subagent.started",
      "subagent.finished",
      "agent.task.completed",
      "agent.commitment.updated"
    ]);
    assert.equal(events[1].data.parentAgentId, "lead");

    // A LocalSandbox with inheritEnv: true passes the whole parent environment: the same secret gets through.
    const leaky = await new CommandSubagentRunner().run({ task: TASK, profile: reviewerProfile(), sandbox: new LocalSandbox({ mode: "local", root: tempDir("omega-cookbook-52-leak-"), inheritEnv: true }) });
    assert.match(leaky.stdout, /^parent secret visible: yes$/m);
  } finally {
    delete process.env.FAKE_API_KEY;
  }
});

test("runner: a non-zero exit is `failed`, and timeoutMs kills a hung subagent", async () => {
  const strict = await reviewOnce({ task: TASK, profile: reviewerProfile({ flags: ["--strict"] }) });
  assert.equal(strict.result.status, "failed");
  assert.equal(strict.result.exitCode, 2);
  assert.equal(strict.events.at(-3).kind, "subagent.failed");

  const started = Date.now();
  const hung = await reviewOnce({ task: TASK, profile: reviewerProfile({ flags: ["--hang"], timeoutMs: 300 }) });
  assert.equal(hung.result.status, "timed_out");
  assert.equal(hung.result.timedOut, true);
  assert.ok(Date.now() - started < 5_000, "killed at the timeout, not left running");
  assert.equal(hung.events.at(-3).kind, "subagent.timed_out");
});

test("supervisor: sessions persist, a runaway is cancelled, and replays compare", () => {
  const { startedAs, cancelRequested, done, again, stopped, persisted, same, worse } = supervised;
  assert.deepEqual(startedAs, ["running", "running", "running"]);
  assert.equal(cancelRequested.status, "cancel_requested");
  assert.equal(cancelRequested.cancelReason, "operator stopped a runaway review");
  assert.equal(done.status, "succeeded");
  assert.equal(again.status, "succeeded");
  assert.equal(stopped.status, "cancelled");
  assert.equal(stopped.result.cancelled, true);

  // A second store instance reads all three sessions back from the file.
  assert.deepEqual(
    persisted.map((session) => [session.id, session.status]).sort(),
    [[done.id, "succeeded"], [again.id, "succeeded"], [stopped.id, "cancelled"]].sort()
  );

  // Same task, same outcome, within the recipe's 5 s timing tolerance: not a regression.
  assert.equal(same.regressed, false);
  assert.equal(same.passed, true);
  assert.equal(worse.regressed, true);
  assert.equal(worse.passed, false);
  assert.ok(worse.changes.some((change) => change.severity === "critical" && change.summary === "Subagent status changed from succeeded to cancelled."));
});

test("by default, timing noise is not a regression: 1 ms slower or faster changes nothing", () => {
  // Timing is made deterministic by editing a replay's recorded duration instead of running twice.
  const base = createSubagentSessionReplay(supervised.done);
  assert.equal(typeof base.budget.durationMs, "number");
  const shifted = (deltaMs) => ({ ...base, budget: { ...base.budget, durationMs: base.budget.durationMs + deltaMs } });

  // The default tolerance is the larger of 250 ms and 10% of the baseline's duration.
  const slower = compareSubagentSessionReplays(base, shifted(1));
  assert.deepEqual([slower.regressed, slower.passed, slower.improved], [false, true, false]);
  assert.deepEqual(slower.changes.filter((change) => change.code.startsWith("duration_")), []);
  const faster = compareSubagentSessionReplays(base, shifted(-1));
  assert.deepEqual([faster.regressed, faster.passed, faster.improved], [false, true, false]);
  // Past the tolerance, a slowdown is a `warning`, which sets `regressed`; `passed` only turns false on a
  // `critical` change, which is what `replay-compare --check` gates on.
  const muchSlower = compareSubagentSessionReplays(base, shifted(base.budget.durationMs + 1_000));
  assert.deepEqual([muchSlower.regressed, muchSlower.passed], [true, true]);
  assert.deepEqual(muchSlower.changes.map((change) => [change.code, change.severity]), [["duration_regressed", "warning"]]);
  // 0 restores the strict comparison.
  assert.equal(compareSubagentSessionReplays(base, shifted(1), { maxDurationRegressionMs: 0 }).regressed, true);
});

test("CLI: `omega subagent run` records sessions; replay-compare --check exits 1 only when the comparison fails", () => {
  const { baseline, rerun, strict, replay, sameCheck, strictCheck } = cli;
  assert.equal(baseline.exit, 0, baseline.stderr);
  assert.equal(baseline.json.result.status, "succeeded");
  assert.equal(baseline.json.subagentSession.status, "succeeded");
  assert.match(baseline.json.result.stdout, /^REVIEW diff: add retry to upload\(\)$/m);
  // The CLI starts the subagent from a minimal environment (no --pass-env or --inherit-env here).
  assert.match(baseline.json.result.stdout, /^parent secret visible: no$/m);
  assert.equal(rerun.exit, 0);

  assert.equal(strict.exit, 1);
  assert.equal(strict.json.result.status, "failed");
  assert.equal(strict.json.result.exitCode, 2);

  assert.equal(replay.exit, 0);
  assert.equal(replay.json.replay.protocol, "omega-subagent-session-replay/v0");
  assert.equal(replay.json.replay.status, "succeeded");

  assert.equal(sameCheck.exit, 0);
  assert.equal(sameCheck.json.comparison.regressed, false);
  assert.equal(strictCheck.exit, 1);
  assert.equal(strictCheck.json.comparison.regressed, true);
  assert.ok(strictCheck.json.comparison.changes.some((change) => change.severity === "critical" && /succeeded to failed/.test(change.summary)));
});

test("recovery: planning is read-only, and a stale worker's claimed delegation is re-delivered exactly once", () => {
  const r = recovery;
  assert.equal(r.claimed.json.claimed, true);
  assert.equal(r.claimed.json.delivery.id, r.delegation);

  // The mailbox session, saved as an interactive-worker-session record. It is `active`: both sides
  // spoke, and the worker has not reported a result.
  assert.equal(r.saved.exit, 0, r.saved.stderr);
  assert.equal(r.saved.json.record.kind, "interactive_worker_session");
  assert.equal(r.saved.json.record.status, "active");

  // One minute later the worker is merely quiet; ten minutes later it is presumed orphaned.
  assert.equal(r.quiet.exit, 0);
  assert.equal(r.quiet.json.plan.decisions[0].decision, "resume");
  assert.deepEqual(r.quiet.json.plan.redeliver, []);
  assert.equal(r.stale.exit, 0, "--check fails only a blocked plan; this one is degraded");
  const plan = r.stale.json.plan;
  assert.equal(plan.protocol, "omega-worker-recovery-plan/v0");
  assert.equal(plan.recoveryStatus, "degraded");
  assert.deepEqual(plan.restart, [r.session]);
  // Only the unacknowledged delegation is in flight: the lead acknowledged the worker's progress note.
  assert.deepEqual(plan.redeliver, [r.delegation]);
  assert.match(plan.decisions[0].reason, /presumed orphaned$/);
  assert.match(r.stale.json.next.applyRecoveryCommand, /^omega workers apply-recovery --plan recovery-plan\.json /);

  // Planning did not touch the mailbox.
  assert.deepEqual(r.deliveriesAfterPlan, r.deliveriesBefore);
  assert.equal(r.deliveriesBefore.length, 2);

  // Apply: one re-delivery. Apply again: nothing new.
  assert.equal(r.applied.exit, 0);
  assert.equal(r.applied.json.execution.counts.restarted, 1);
  assert.equal(r.applied.json.execution.counts.redelivered, 1);
  assert.equal(r.applied.json.execution.redeliveries[0].deliveryId, r.delegation);
  assert.equal(r.reapplied.json.execution.counts.redelivered, 0);
  assert.equal(r.reapplied.json.execution.counts.alreadyRedelivered, 1);

  // The restarted worker claims the copy, which points back at the original.
  const copy = r.reclaimed.json.delivery;
  assert.equal(copy.id, r.redelivery);
  assert.equal(copy.metadata.recoveryRedeliveredFrom, r.delegation);
  assert.equal(copy.message.content, "Fix test_upload_retry");
  assert.equal(r.acked.exit, 0);
  assert.equal(r.closedOriginal.exit, 0);
  assert.equal(r.nothingLeft.json.claimed, false);

  const final = Object.fromEntries(r.deliveriesFinal.map((delivery) => [delivery.id, delivery]));
  assert.equal(Object.keys(final).length, 3);
  assert.ok(r.deliveriesFinal.every((delivery) => delivery.status === "acknowledged"));
  assert.deepEqual(final[r.redelivery].evidenceRefs, ["ci:run/5120"]);
  assert.equal(final[r.delegation].acknowledgement.summary, `superseded by ${r.redelivery}`);
});

test("recovery: an original left claimed is not handed out again once its lease expires", () => {
  const dir = tempDir("omega-cookbook-52-lease-");
  const mailbox = ["--store", "mailboxes.json", "--json"];
  const step = (args) => omega(args, { cwd: dir });
  const session = step(["agent-mailbox", "open", "--objective", "o", "--participant", "main:agent:main", "--participant", "worker:agent:worker", "--worker", "agent:worker", ...mailbox]).json.session.id;
  const original = step(["agent-mailbox", "send", session, "--from", "agent:main", "--to", "agent:worker", "--intent", "delegation", "--content", "do it", ...mailbox]).json.delivery.id;
  step(["agent-mailbox", "claim", session, "--to", "agent:worker", "--claimer", "agent:worker", "--lease-ms", "1", ...mailbox]);
  const note = step(["agent-mailbox", "send", session, "--from", "agent:worker", "--to", "agent:main", "--intent", "status", "--content", "working", ...mailbox]).json.delivery.id;
  step(["agent-mailbox", "ack", note, "--by", "agent:main", "--status", "handled", ...mailbox]);
  step(["delegated-work", "interactive-session-save", session, "--mailbox-store", "mailboxes.json", "--store", "dw.json", "--json"]);
  const at = new Date(Date.now() + 600_000).toISOString();
  step(["workers", "recovery-plan", "--sessions", "dw.json", "--mailbox-store", "mailboxes.json", "--session-store", "rs.json", "--at", at, "--out", "plan.json", "--json"]);
  const applied = step(["workers", "apply-recovery", "--plan", "plan.json", "--mailbox-store", "mailboxes.json", "--session-store", "rs.json", "--json"]);
  assert.equal(applied.json.execution.counts.redelivered, 1);

  const first = step(["agent-mailbox", "claim", session, "--to", "agent:worker", "--claimer", "agent:worker", ...mailbox]);
  step(["agent-mailbox", "ack", first.json.delivery.id, "--by", "agent:worker", "--status", "handled", ...mailbox]);
  const second = step(["agent-mailbox", "claim", session, "--to", "agent:worker", "--claimer", "agent:worker", ...mailbox]);
  // Only the re-delivery is claimable: the expired original it supersedes is skipped.
  const copy = applied.json.execution.redeliveries[0].redeliveryId;
  assert.equal(first.json.delivery.id, copy);
  assert.notEqual(first.json.delivery.id, original);
  assert.equal(second.json.claimed, false);
});

test("node examples/cookbook/52-supervise-cli-subagents/index.mjs prints all three parts", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 110_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^ {2}\| parent secret visible: no$/m);
  assert.match(child.stdout, /^supervisor: started running\/running\/running; runaway cancel_requested -> cancelled; 3 sessions persisted$/m);
  assert.match(child.stdout, /^omega subagent run: exits 0\/0\/1 \(strict review fails\); parent secret visible: no$/m);
  assert.match(child.stdout, /^omega subagent replay-compare --check: rerun exit 0, strict exit 1$/m);
  assert.match(child.stdout, /^recovery-plan at \+1 min: resume; at \+10 min: restart, redeliver 1 \(degraded\), exit 0$/m);
  assert.match(child.stdout, /^apply-recovery: redelivered=1; again: redelivered=0 alreadyRedelivered=1$/m);
});
