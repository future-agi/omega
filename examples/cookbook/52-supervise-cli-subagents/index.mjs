/**
 * Cookbook 52: supervise CLI subagents, and recover a worker that crashed mid-task.
 *
 * A subagent here is any command-line program that takes a task on stdin and prints a result:
 * a coding-agent CLI, a review bot, a shell pipeline. This recipe uses reviewer-cli.mjs, a small
 * stand-in code reviewer, and drives it three ways:
 *
 *   1. Library: CommandSubagentRunner runs it once in a sandbox that does not pass the parent's
 *      environment through. SubagentSupervisor runs several as durable sessions, cancels a runaway
 *      one, and replays two sessions to compare them.
 *   2. CLI: `omega subagent run` records sessions, and `omega subagent replay-compare --check`
 *      fails a CI step when a candidate regressed against its baseline.
 *   3. Crash recovery: a lead hands work to a worker through `omega agent-mailbox`. The worker
 *      claims it, reports progress, and dies. `omega workers recovery-plan` sees the orphaned
 *      delegation without touching anything, and `omega workers apply-recovery` re-delivers it
 *      exactly once, so a restarted worker can finish it.
 *
 * No model is involved: the subagent is a program, and the lead's messages are CLI calls.
 *
 *     node examples/cookbook/52-supervise-cli-subagents/index.mjs
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  InMemoryTraceSink,
  LocalSandbox,
  SubagentSupervisor,
  compareSubagentSessionReplays,
  createShellSubagentProfile,
  createSubagentSessionReplay
} from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REVIEWER_CLI = join(HERE, "reviewer-cli.mjs");
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");

// ---------------------------------------------------------------------------------------------
// Part 1: the library
// ---------------------------------------------------------------------------------------------

// 1. A profile says how to launch the subagent. The task is written to its stdin. `env` is the only
//    environment it gets beyond PATH/HOME/TMPDIR, because the sandbox below does not inherit.
export function reviewerProfile({ flags = [], timeoutMs = 10_000 } = {}) {
  return createShellSubagentProfile({
    id: `reviewer${flags.join("")}`,
    name: "Code reviewer CLI",
    command: process.execPath,
    args: [REVIEWER_CLI, ...flags],
    env: { REVIEW_STYLE: "terse" },
    timeoutMs
  });
}

export const sandboxFor = (root) => new LocalSandbox({ mode: "local", root, inheritEnv: false });

// 2. One run: the result carries status, exit code, stdout/stderr and bounded evidence, and the
//    trace records the delegation, the process lifecycle and the outcome.
export async function reviewOnce({ task, root = tempDir("omega-cookbook-52-run-"), profile = reviewerProfile() }) {
  const trace = new InMemoryTraceSink();
  const result = await new CommandSubagentRunner().run({ task, profile, sandbox: sandboxFor(root), trace, parent: { agentId: "lead" } });
  return { result, events: trace.events };
}

// 3. Durable sessions: start several, cancel a runaway, wait, then replay and compare from the store.
export async function superviseReviews({ root = tempDir("omega-cookbook-52-sup-") } = {}) {
  const storePath = join(root, "subagent-sessions.json");
  const supervisor = new SubagentSupervisor({ store: new FileSubagentSessionStore(storePath) });
  const sandbox = sandboxFor(root);
  try {
    const first = await supervisor.start({ task: "diff: rename helper to formatPrice", profile: reviewerProfile(), sandbox });
    const rerun = await supervisor.start({ task: "diff: rename helper to formatPrice", profile: reviewerProfile(), sandbox });
    const runaway = await supervisor.start({ task: "diff: rewrite the upload module", profile: reviewerProfile({ flags: ["--hang"] }), sandbox });
    const startedAs = [first.status, rerun.status, runaway.status];

    const cancelRequested = await supervisor.cancel(runaway.id, "operator stopped a runaway review");
    const [done, again, stopped] = await Promise.all([supervisor.wait(first.id), supervisor.wait(rerun.id), supervisor.wait(runaway.id)]);

    // A fresh store instance reads what was persisted. Allow 5 s of timing noise: by default any slowdown regresses.
    const persisted = await new FileSubagentSessionStore(storePath).list();
    const replay = (session) => createSubagentSessionReplay(session);
    const same = compareSubagentSessionReplays(replay(done), replay(again), { maxDurationRegressionMs: 5_000 });
    const worse = compareSubagentSessionReplays(replay(done), replay(stopped), { maxDurationRegressionMs: 5_000 });
    return { storePath, startedAs, cancelRequested, done, again, stopped, persisted, same, worse };
  } finally {
    supervisor.dispose();
  }
}

// ---------------------------------------------------------------------------------------------
// Part 2 and 3: the CLI
// ---------------------------------------------------------------------------------------------

// 4. Run the real CLI with a throwaway HOME and the update check off. Ambient Google credentials
//    are dropped so no command can reach a cloud project. FAKE_API_KEY stands in for a secret in
//    your shell, to show what `omega subagent run` passes through.
let home;
export function omega(args, { cwd }) {
  home ??= tempDir("omega-cookbook-52-home-");
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", FAKE_API_KEY: "sk-fake-for-the-demo" };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete env[name];
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [OMEGA_BIN, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  let json;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    json = undefined;
  }
  return { exit: run.status, stdout: run.stdout, stderr: run.stderr, json };
}

// 5. Record reviews as sessions, then gate on a replay comparison the way a CI step would (5 s timing tolerance).
export function cliReviewSessions({ dir = tempDir("omega-cookbook-52-cli-") } = {}) {
  const store = "subagent-sessions.json";
  const change = "diff: add retry to upload()\n+ // TODO add backoff";
  const review = (...flags) =>
    omega(["subagent", "run", "--command", process.execPath, "--arg", REVIEWER_CLI, ...flags.flatMap((flag) => ["--arg", flag]), "--task", change, "--store", store, "--json"], { cwd: dir });

  const baseline = review();
  const rerun = review();
  const strict = review("--strict");
  const id = (run) => run.json.subagentSession.id;
  const replay = omega(["subagent", "replay", id(baseline), "--store", store, "--json"], { cwd: dir });
  const compare = (candidate) =>
    omega(["subagent", "replay-compare", "--baseline", id(baseline), "--candidate", id(candidate), "--store", store, "--max-duration-regression-ms", "5000", "--check", "--json"], { cwd: dir });
  return { dir, baseline, rerun, strict, replay, sameCheck: compare(rerun), strictCheck: compare(strict) };
}

// 6. A lead delegates through the mailbox; the worker claims the work, reports progress, and dies.
export function recoverCrashedWorker({ dir = tempDir("omega-cookbook-52-mbx-"), now = Date.now() } = {}) {
  const mailbox = ["--store", "mailboxes.json", "--json"];
  const step = (args) => omega(args, { cwd: dir });
  const opened = step(["agent-mailbox", "open", "--objective", "Fix the flaky upload test", "--participant", "main:agent:main", "--participant", "worker:agent:worker", "--worker", "agent:worker", ...mailbox]);
  const session = opened.json.session.id;
  const delegation = step(["agent-mailbox", "send", session, "--from", "agent:main", "--to", "agent:worker", "--intent", "delegation", "--content", "Fix test_upload_retry", "--thread-id", "work-1", ...mailbox]).json.delivery.id;
  const claimed = step(["agent-mailbox", "claim", session, "--to", "agent:worker", "--claimer", "agent:worker", "--lease-ms", "60000", ...mailbox]);
  const progress = step(["agent-mailbox", "send", session, "--from", "agent:worker", "--to", "agent:main", "--intent", "status", "--content", "Reproduced the flake; starting a fix", "--thread-id", "work-1", ...mailbox]).json.delivery.id;
  step(["agent-mailbox", "ack", progress, "--by", "agent:main", "--status", "handled", "--summary", "noted", ...mailbox]);
  // The worker process dies here, holding the claimed delegation it never acknowledged.

  // Snapshot the mailbox session as an interactive-worker-session record in a delegated-work store.
  const saved = step(["delegated-work", "interactive-session-save", session, "--mailbox-store", "mailboxes.json", "--store", "delegated-work.json", "--json"]);

  // Plan (read-only) at two moments: 1 minute later the worker is merely quiet; 10 minutes later it
  // is past the default 5-minute staleness and presumed orphaned.
  const at = (minutes) => new Date(now + minutes * 60_000).toISOString();
  const planArgs = ["workers", "recovery-plan", "--sessions", "delegated-work.json", "--mailbox-store", "mailboxes.json", "--session-store", "worker-recovery.json"];
  const quiet = step([...planArgs, "--at", at(1), "--json"]);
  const deliveriesBefore = step(["agent-mailbox", "deliveries", "--session-id", session, ...mailbox]).json.deliveries;
  const stale = step([...planArgs, "--at", at(10), "--out", "recovery-plan.json", "--check", "--json"]);
  const deliveriesAfterPlan = step(["agent-mailbox", "deliveries", "--session-id", session, ...mailbox]).json.deliveries;

  // Apply the plan twice: the second apply must not deliver the work again.
  const applyArgs = ["workers", "apply-recovery", "--plan", "recovery-plan.json", "--mailbox-store", "mailboxes.json", "--session-store", "worker-recovery.json", "--json"];
  const applied = step(applyArgs);
  const reapplied = step(applyArgs);

  // The restarted worker claims the re-delivered copy, finishes, and acknowledges with evidence.
  const reclaimed = step(["agent-mailbox", "claim", session, "--to", "agent:worker", "--claimer", "agent:worker", ...mailbox]);
  const redelivery = reclaimed.json.delivery.id;
  const acked = step(["agent-mailbox", "ack", redelivery, "--by", "agent:worker", "--status", "handled", "--summary", "retry test fixed", "--evidence-ref", "ci:run/5120", ...mailbox]);
  // Recovery leaves the original delivery claimed, and claim skips it once its copy exists. Close it
  // too, so the mailbox records it as handled.
  const closedOriginal = step(["agent-mailbox", "ack", delegation, "--by", "agent:worker", "--status", "handled", "--summary", `superseded by ${redelivery}`, ...mailbox]);
  const nothingLeft = step(["agent-mailbox", "claim", session, "--to", "agent:worker", "--claimer", "agent:worker", ...mailbox]);
  const deliveriesFinal = step(["agent-mailbox", "deliveries", "--session-id", session, ...mailbox]).json.deliveries;
  return { dir, session, delegation, claimed, progress, saved, quiet, stale, deliveriesBefore, deliveriesAfterPlan, applied, reapplied, reclaimed, redelivery, acked, closedOriginal, nothingLeft, deliveriesFinal };
}

if (isMain(import.meta.url)) {
  process.env.FAKE_API_KEY ??= "sk-fake-for-the-demo"; // a secret in the parent's environment
  const once = await reviewOnce({ task: "diff: add retry to upload()\n+ // TODO add backoff" });
  console.log(`runner: ${once.result.status} exit=${once.result.exitCode} events=${once.events.map((event) => event.kind).join(",")}`);
  console.log(once.result.stdout.trimEnd().replace(/^/gm, "  | "));

  const sup = await superviseReviews();
  console.log(`supervisor: started ${sup.startedAs.join("/")}; runaway ${sup.cancelRequested.status} -> ${sup.stopped.status}; ${sup.persisted.length} sessions persisted`);
  console.log(`  compare rerun: regressed=${sup.same.regressed}; compare runaway: regressed=${sup.worse.regressed} (${sup.worse.changes.find((change) => change.severity === "critical").summary})`);

  const cli = cliReviewSessions();
  console.log(`omega subagent run: exits ${cli.baseline.exit}/${cli.rerun.exit}/${cli.strict.exit} (strict review fails); ${cli.baseline.json.result.stdout.match(/parent secret visible: \w+/)[0]}`);
  console.log(`omega subagent replay-compare --check: rerun exit ${cli.sameCheck.exit}, strict exit ${cli.strictCheck.exit}`);

  const rec = recoverCrashedWorker();
  const plan = rec.stale.json.plan;
  console.log(`recovery-plan at +1 min: ${rec.quiet.json.plan.decisions[0].decision}; at +10 min: ${plan.decisions[0].decision}, redeliver ${plan.redeliver.length} (${plan.recoveryStatus}), exit ${rec.stale.exit}`);
  console.log(`apply-recovery: redelivered=${rec.applied.json.execution.counts.redelivered}; again: redelivered=${rec.reapplied.json.execution.counts.redelivered} alreadyRedelivered=${rec.reapplied.json.execution.counts.alreadyRedelivered}`);
  for (const delivery of rec.deliveriesFinal) {
    const note = delivery.id === rec.redelivery ? " (re-delivered copy)" : delivery.id === rec.delegation ? " (original, closed as superseded)" : "";
    console.log(`  ${delivery.message.intent.padEnd(10)} ${delivery.message.from.id} -> ${delivery.message.to.id}: ${delivery.status}${note}`);
  }
}
