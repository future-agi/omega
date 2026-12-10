// Delegated work, "three lanes, one repo": a lead plans three coding lanes on one repository,
// leases disjoint file scopes (the third lane overlaps and is refused before it starts), opens a
// git worktree per lease, hands each lane its task through the mailbox, runs the workers in
// parallel, captures and checks their patches, reviews them, and merges each one back only when
// the whole suite passes in an isolated copy. The workers are a scripted coding CLI (coder.ts), so
// no model is involved.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  InMemoryAgentMailboxStore,
  LocalSandbox,
  compareOmegaWorkerPatchCaptures,
  createDelegatedWorkSession,
  createLocalMergeBackEnvironment,
  createOmegaCodeReviewReceipt,
  createOmegaDelegatedWorkDispatchPlan,
  createOmegaMergeReconciliationReceipt,
  createOmegaRestCycleConsolidation,
  createOmegaWorkerCommandApproval,
  createOmegaWorkerPatchCaptureFromGit,
  createOmegaWorkerRuntimeContract,
  createOmegaWorktreeLease,
  evaluateOmegaWorkerRuntimeSession,
  evaluateOmegaWorktreeLeaseConflicts,
  evaluateOmegaWorktreeScopeHandoff,
  indexPatchContentDigests,
  mergeBackForgedCode,
  omegaDelegatedWorkDispatchPlanToMailboxInputs,
  openCodeWorkerPatchReleaseGate,
  recordCodeWorkerPatchConsolidation,
  recordCodeWorkerPatchMerge,
  recordCodeWorkerPatchReviewOutcome,
  runOmegaWorkerRuntimeSession,
  transitionOmegaWorktreeLease,
  type AgentMailboxStore,
  type OmegaCodeWorkerPatchReleaseGate,
  type OmegaWorkerPatchCapture,
  type OmegaWorktreeLease
} from "@omega/core";
import { CODER } from "./coder.ts";
import { createShop, git, type Shop } from "./shop.ts";

const AT = "2026-09-27T10:00:00.000Z";
const lead = { id: "agent:lead", kind: "agent" as const };
const FORBIDDEN = ["check.js", "test/receipt.js"];
const LANES = [
  { id: "discount", worker: "agent:coder-1", check: "test/price.js",
    scope: ["src/price.js", "test/price.js"], task: "discount: 10% off orders of $100 or more" },
  { id: "currency", worker: "agent:coder-2", check: "test/format.js",
    scope: ["src/format.js", "test/format.js"], task: "currency: show money() with a $ sign" },
  { id: "hotfix", worker: "agent:coder-3", check: "test/price.js",
    scope: ["src"], task: "hotfix: round totals to whole cents" }
];
type Lane = (typeof LANES)[number];
const laneOf = (id: string): Lane => LANES.find((lane) => lane.id === id)!;
const laneDir = (shop: Shop, lease: OmegaWorktreeLease) => join(shop.root, "lanes", lease.branch!);

// 1. Plan the lanes, then lease each lane's scope; a lane whose scope overlaps a lease is refused.
export function planLanes() {
  const plan = createOmegaDelegatedWorkDispatchPlan({
    planId: "shop-sprint",
    objective: "Ship the discount and currency changes",
    from: lead,
    createdAt: AT,
    workItems: LANES.map((lane) => ({
      workItemId: lane.id,
      to: { id: lane.worker, kind: "subagent" as const },
      content: lane.task
    }))
  });
  const leases: OmegaWorktreeLease[] = [];
  const refused: string[] = [];
  for (const item of plan.workItems) {
    const lease = createOmegaWorktreeLease({
      leaseId: `lease-${item.workItemId}`,
      owner: item.to,
      mergeOwner: lead,
      paths: laneOf(item.workItemId).scope,
      branch: item.workItemId,
      baseRef: "main",
      createdAt: AT
    });
    const check = evaluateOmegaWorktreeLeaseConflicts([...leases, lease], { evaluatedAt: AT });
    if (check.status === "blocked") {
      const overlaps = check.conflicts.map((c) => `${c.leftLeaseId} (${c.overlappingPaths[0]})`);
      refused.push(`refused ${item.workItemId}: overlaps ${overlaps.join(", ")}`);
      continue;
    }
    leases.push(lease);
  }
  return { plan, leases, refused };
}

// 2. Open a git worktree per lease, and queue each leased lane's task in the mailbox.
export async function openLanes(shop: Shop, plan: ReturnType<typeof planLanes>["plan"],
  leases: readonly OmegaWorktreeLease[]) {
  const mailbox = new InMemoryAgentMailboxStore();
  const { session, deliveries } = omegaDelegatedWorkDispatchPlanToMailboxInputs(plan);
  await mailbox.saveSession(session);
  const leased = new Set(leases.map((lease) => lease.owner.id));
  for (const delivery of deliveries) {
    if (leased.has(delivery.message.to.id)) await mailbox.appendDelivery(delivery);
  }
  for (const lease of leases) {
    git(shop.repo, "worktree", "add", "-q", "-b", lease.branch!, laneDir(shop, lease), "main");
  }
  return mailbox;
}

// 3. Each worker claims its task, runs in its own worktree, and leaves a patch with digests.
const coder = createOmegaWorkerRuntimeContract({
  runtimeId: "scripted-coder",
  command: process.execPath,
  args: ["-e", CODER],
  createdAt: AT
});

export async function runLane(shop: Shop, mailbox: AgentMailboxStore, sessionId: string,
  lease: OmegaWorktreeLease) {
  const dir = laneDir(shop, lease);
  const job = await mailbox.claimNextDelivery({ sessionId, toId: lease.owner.id }, lease.owner);
  const sandbox = new LocalSandbox({ mode: "local", root: dir, inheritEnv: false });
  const run = await runOmegaWorkerRuntimeSession(coder, {
    task: String(job?.message.content),
    sandbox,
    sessionId: `run-${lease.branch}`
  });
  git(dir, "add", "-A");
  const patch = createOmegaWorkerPatchCaptureFromGit({
    captureId: `patch-${lease.branch}`,
    createdAt: AT,
    statusPorcelain: git(dir, "status", "--porcelain=v1", "-uall"),
    numstat: git(dir, "diff", "--cached", "--numstat"),
    diffText: git(dir, "diff", "--cached"),
    workItemId: lease.branch!,
    worktreeLeaseId: lease.leaseId
  });
  await mailbox.acknowledgeDelivery(job!.id, {
    status: "handled",
    by: lease.owner,
    evidenceRefs: [`omega://worker-patch-captures/${patch.captureId}`]
  });
  return { lease, sandbox, run, patch, evaluation: evaluateOmegaWorkerRuntimeSession(run) };
}

// 4. Review a lane: its changed files must stay in its scope, and its own check must pass.
export async function reviewLane(lane: Awaited<ReturnType<typeof runLane>>) {
  const { lease, sandbox, run, patch } = lane;
  const scope = evaluateOmegaWorktreeScopeHandoff({
    writeScope: lease.paths,
    forbiddenScope: FORBIDDEN,
    patchCapture: patch,
    evaluatedAt: AT
  });
  const own = laneOf(lease.branch!).check;
  const check = await sandbox.run({ command: process.execPath, args: [own] });
  const session = createDelegatedWorkSession({
    sessionId: `lane-${lease.branch}`,
    createdAt: AT,
    status: run.status,
    objective: laneOf(lease.branch!).task,
    planId: "shop-sprint",
    workItemId: lease.branch!,
    worker: lease.owner,
    integrator: lead,
    runtime: { kind: "code_worker", profileId: coder.runtimeId },
    worktreeLeases: [lease],
    transcriptRefs: [`omega://worker-runtime-sessions/${run.sessionId}`],
    patchRefs: [`omega://worker-patch-captures/${patch.captureId}`]
  });
  const review = createOmegaCodeReviewReceipt({
    session,
    reviewedAt: AT,
    findings: scope.findings.map((finding) => ({ severity: "blocking", summary: finding.summary })),
    commands: [{ cmd: `node ${own}`, exitCode: check.exitCode }]
  });
  return { ...lane, scope, session, review };
}

// 5. Merge a reviewed lane back only when the whole suite passes on main plus the lane's files.
const VERIFY = `${JSON.stringify(process.execPath)} check.js`;

export async function mergeLane(shop: Shop, lane: Awaited<ReturnType<typeof reviewLane>>) {
  const { lease, patch, session, review } = lane;
  let gate = openCodeWorkerPatchReleaseGate({
    gateId: `gate-${lease.branch}`,
    patch,
    policy: { reviewRequired: true, mergeRequired: true, restCycleRequired: true },
    openedAt: AT
  });
  gate = recordCodeWorkerPatchReviewOutcome(gate, {
    approved: review.status === "approved",
    receiptRef: review.receiptId,
    at: AT
  });
  if (review.status !== "approved" || lane.scope.status !== "passed" || gate.stage !== "reviewed") {
    throw new Error(`Lane ${lease.branch} requires a passing scope check and an approved review before merge-back.`);
  }
  const files = patch.files.map((file) => ({
    path: file.path,
    content: readFileSync(join(laneDir(shop, lease), file.path), "utf8")
  }));
  const env = createLocalMergeBackEnvironment({
    canonicalRoot: shop.repo,
    seedFromCanonical: true,
    tmpRoot: join(shop.root, "merge")
  });
  const result = await mergeBackForgedCode(
    { id: lease.branch!, sourceTeamId: lease.owner.id, goalId: "shop-sprint", files,
      verifyCommand: VERIFY },
    env
  );
  const merge = createOmegaMergeReconciliationReceipt({
    receiptId: `merge-${lease.branch}`,
    integrator: lead,
    reconciledAt: AT,
    sessions: [session],
    reviews: [review],
    commands: [{ cmd: "node check.js", exitCode: result.verifyPassed ? 0 : 1 }],
    ...(result.merged ? {} : { followUpWorkItemIds: [`${lease.branch}-fix`] })
  });
  if (result.merged) {
    gate = recordCodeWorkerPatchMerge(gate, { receiptRef: merge.receiptId, at: AT });
  }
  return { ...lane, gate, result, merge };
}

// 6. On main: the merged change must be the reviewed change, byte for byte, before it is committed.
export function commitMerged(shop: Shop, patch: OmegaWorkerPatchCapture) {
  git(shop.repo, "add", "-A");
  const onMain = createOmegaWorkerPatchCaptureFromGit({
    captureId: `main-${patch.workItemId}`,
    createdAt: AT,
    statusPorcelain: git(shop.repo, "status", "--porcelain=v1", "-uall"),
    numstat: git(shop.repo, "diff", "--cached", "--numstat"),
    diffText: git(shop.repo, "diff", "--cached")
  });
  const same = compareOmegaWorkerPatchCaptures(patch, onMain, { createdAt: AT });
  if (same.status === "identical") {
    git(shop.repo, "commit", "-q", "-m", `Merge ${patch.workItemId}`);
  }
  return same;
}

export async function main() {
  const shop = createShop();
  const { plan, leases, refused } = planLanes();
  console.log(`plan ${plan.planId}: ${plan.workItems.length} lanes from ${plan.from.id}`);
  for (const lease of leases) console.log(`lease ${lease.branch}: ${lease.paths.join(", ")}`);
  for (const line of refused) console.log(line);

  const mailbox = await openLanes(shop, plan, leases);
  const ran = await Promise.all(
    leases.map((lease) => runLane(shop, mailbox, plan.sessionId, lease)));
  const reviewed: Awaited<ReturnType<typeof reviewLane>>[] = [];
  for (const lane of ran) {
    const { lease, run, evaluation, patch } = lane;
    const digests = indexPatchContentDigests(patch.diff).digests;
    const { filesChanged, insertions, deletions } = patch.stats;
    const stats = `${filesChanged} files +${insertions} -${deletions}`;
    console.log(`${lease.branch}: worker ${run.status}, eval ${evaluation.status}, patch ${stats}`);
    for (const [path, digest] of digests) console.log(`  ${path} sha256:${digest.slice(0, 12)}`);
    const done = await reviewLane(lane);
    console.log(`  scope ${done.scope.status}; review ${done.review.status}`);
    reviewed.push(done);
  }

  const approval = createOmegaWorkerCommandApproval({
    command: VERIFY,
    policy: { allow: ["*check.js"] },
    workerId: lead.id,
    at: AT
  });
  console.log(`verify command: ${approval.decision} (${approval.reasons[0]})`);
  if (approval.decision !== "allowed") throw new Error(`verify command ${approval.decision}`);
  const merged: Awaited<ReturnType<typeof mergeLane>>[] = [];
  const gates: OmegaCodeWorkerPatchReleaseGate[] = [];
  for (const lane of reviewed) {
    const done = await mergeLane(shop, lane);
    const failing = done.result.verifyOutput?.match(/test\/[a-z]+\.js/)?.[0];
    // A refusal that never reached the suite (copying the repository or a path check failed) says why.
    const why = failing !== undefined ? ` (${failing} failed)` : done.result.merged ? "" : ` (${done.result.reason})`;
    console.log(`merge-back ${lane.lease.branch}: ${done.result.merged ? "merged" : "refused"}${why}`);
    const followUp = done.merge.followUpWorkItemIds;
    console.log(`  merge receipt: ${done.merge.status}` +
      (followUp.length > 0 ? `, follow-up ${followUp.join(", ")}` : ""));
    if (done.result.merged) {
      console.log(`  on main vs reviewed patch: ${commitMerged(shop, lane.patch).status}`);
      merged.push(done);
    }
    gates.push(done.gate);
  }

  const rest = createOmegaRestCycleConsolidation({
    receiptId: "rest-shop-sprint",
    consolidatedAt: AT,
    sessions: merged.map((lane) => lane.session),
    reviews: merged.map((lane) => lane.review),
    merges: merged.map((lane) => lane.merge),
    learningArtifactRefs: ["lesson: a lane's own check is not the suite; merge-back runs the suite"]
  });
  console.log(`rest: ${rest.status}`);
  const finalGates = gates.map((gate) =>
    merged.some((lane) => lane.gate.gateId === gate.gateId)
      ? recordCodeWorkerPatchConsolidation(gate, { receiptRef: rest.receiptId, at: AT })
      : gate);
  for (const gate of finalGates) console.log(`gate ${gate.workItemId}: ${gate.stage}`);
  const finalLeases = leases.map((lease) =>
    merged.some((lane) => lane.lease.leaseId === lease.leaseId)
      ? transitionOmegaWorktreeLease({ lease, status: "released", transitionedAt: AT })
      : lease);
  const leaseStates = finalLeases.map((lease) => `${lease.branch} ${lease.status}`);
  console.log(`leases: ${leaseStates.join(", ")}`);
  return { shop, plan, leases, refused, ran, reviewed, merged, gates: finalGates, rest, approval };
}

if (process.argv[1] === import.meta.filename) await main();
