// Living agents, complex example: an order desk that gets better across three versions. Each
// version serves traffic, every run is graded, a learning cycle proposes a spec change from the
// graded runs, and the change ships only if held-out replay says it wins without forgetting.
import {
  AgentExperienceStore,
  betaPosteriorFromCounts,
  createLineageDag,
  deployAgent,
  deployedAgentToSpec,
  evaluatePromotion,
  getAgentImprovementHistory,
  makeHeldOutReplayer,
  probBetter,
  rollback,
  runImprovementCycle,
  scoreMoatCompounding,
  type CandidateVersion,
  type DeployedAgent,
  type HeldOutEvalSummary,
  type MoatRoundResult,
  type PassCount,
  type PromotionResult
} from "@omega/core";
import {
  ANSWER_FAST, FIRST_SPEC, HELD_OUT, LOOK_IT_UP, REFUND_WINDOW, seededSampler, solverFor
} from "./desk.ts";

const AT = "2026-09-27T09:00:00.000Z";

interface Visit { day: number; question: string; truth: string; complaint?: string }
export const TRAFFIC: Visit[] = [
  { day: 1, question: "What is the status of order A-2?", truth: "processing" },
  { day: 1, question: "What is the status of order A-3?", truth: "cancelled" },
  { day: 1, question: "What is the status of order A-5?", truth: "shipped" },
  { day: 2, question: "What is the status of order A-6?", truth: "processing", complaint: "slow" },
  { day: 2, question: "What is the status of order A-8?", truth: "cancelled", complaint: "slow" },
  { day: 3, question: "How long do I have to ask for a refund?", truth: "within 30 days" },
  { day: 3, question: "Can I still get a refund on something I bought?", truth: "within 30 days" },
  { day: 4, question: "What is the status of order A-4?", truth: "delivered" },
  { day: 4, question: "What is the status of order A-7?", truth: "delivered" },
  { day: 4, question: "Is there a refund window?", truth: "within 30 days" }
];

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const lines: string[] = [];
  let agent: DeployedAgent = deployAgent({ // (1)
    agentId: "order-desk",
    tenantScope: "acme",
    spec: FIRST_SPEC,
    tools: ["lookup_order"],
    successSignal: { kind: "explicit-reward" },
    createdAt: AT
  });
  const store = new AgentExperienceStore();
  const lineage = createLineageDag(); // (2)
  const genesis = JSON.parse(JSON.stringify(deployedAgentToSpec(agent)));
  lineage.add({ id: "v0", parents: [], fitness: 0, summary: "genesis", meta: { spec: genesis } });
  const replay = makeHeldOutReplayer(solverFor(model)); // (3)
  const sampler = seededSampler(42);
  lines.push(`deployed ${agent.agentId} (tenant ${agent.tenantScope}) at ${agent.activeVersion}`);

  /** Serve one day of traffic on the active version and record every graded run. */
  const serve = async (day: number) => {
    const solve = solverFor(model)(deployedAgentToSpec(agent));
    const today = TRAFFIC.filter((visit) => visit.day === day);
    let passed = 0;
    for (const visit of today) {
      const { answer } = await solve(visit.question);
      const score = answer.trim().toLowerCase() === visit.truth ? 1 : 0; // (4)
      const failure = visit.truth === "within 30 days" ? "refund_policy" : "unverified_status";
      const classes = score === 0 ? [failure] : [];
      if (visit.complaint !== undefined) classes.push(visit.complaint); // a user's complaint
      passed += score;
      store.append({
        agentId: agent.agentId, tenantScope: agent.tenantScope, version: agent.activeVersion,
        input: visit.question, outcome: score === 1 ? "success" : "failure", executedScore: score,
        metadata: { weakness: { errorClasses: Object.fromEntries(classes.map((c) => [c, 1])) } },
        at: AT
      });
    }
    lines.push(`day ${day} on ${agent.activeVersion}: ${passed}/${today.length} runs passed`);
  };

  const cycles: { n: number; candidate: CandidateVersion; promotion: PromotionResult }[] = [];
  /** One learning cycle: propose a change from the graded runs, then gate it on held-out replay. */
  const cycle = async (n: number, guards: Record<string, string>) => {
    const candidate = runImprovementCycle({ // (1)
      agent,
      store,
      deps: {
        dueDecider: () => ({ due: true }),
        criteria: { errorClassThreshold: 2, instructionGuards: guards },
        proposedAt: AT,
        consolidateOptions: { now: AT, idFactory: (prefix, i) => `${prefix}_${i}` }
      }
    });
    if (candidate === null) return lines.push(`cycle ${n}: nothing to learn`);
    const added = candidate.spec.changes.map((change) =>
      change.detail.kind === "append_instruction" ? change.detail.sentence : change.kind);
    const active = await replay(deployedAgentToSpec(agent), HELD_OUT); // (2)
    const passes = new Set(active.results.filter((r) => r.proven).map((r) => r.id));
    const heldOut = { tasks: HELD_OUT.tasks.map((t) => ({ ...t, pastPassing: passes.has(t.id) })) };
    const promotion = await evaluatePromotion({ // (3)
      agent, candidate, heldOut, deps: { replay, sampler, lineage, posteriorDraws: 4096, at: AT }
    });
    cycles.push({ n, candidate, promotion });
    const { heldOut: counts, robust, antiForgetting, stage } = promotion.evidence;
    lines.push(`cycle ${n}: candidate adds "${added.join("; ")}"`);
    lines.push(`  held-out ${counts.candidate.passed}/${counts.candidate.total} vs active ` +
      `${counts.active.passed}/${counts.active.total}, ` +
      `P(better) ${robust.probCandidateBetter.toFixed(2)}`);
    if (promotion.decision === "promote" && promotion.lineageNode !== undefined) {
      agent = rollback(agent, promotion.lineageNode.id, lineage).agent; // (4)
      lines.push(`  promoted: now serving ${agent.activeVersion}`);
    } else {
      const regressed = antiForgetting.regressedCapabilities.join(", ") || "none";
      lines.push(`  refused at ${stage} (regressed: ${regressed})`);
    }
  };

  const baseline = deployedAgentToSpec(agent);
  const guards = { unverified_status: LOOK_IT_UP, refund_policy: REFUND_WINDOW };
  const rounds = [await replay(baseline, HELD_OUT)];
  await serve(1);
  await cycle(1, guards);
  await serve(2);
  rounds.push(await replay(deployedAgentToSpec(agent), HELD_OUT));
  await cycle(2, { slow: ANSWER_FAST }); // (5)
  await serve(3);
  await cycle(3, guards);
  await serve(4);
  rounds.push(await replay(deployedAgentToSpec(agent), HELD_OUT));

  const history = getAgentImprovementHistory({ agent, store, lineage }); // (1)
  for (const version of history.versions) {
    const { graded, passed, rate } = version.score;
    lines.push(`history ${version.version}: ${passed}/${graded} passed (${rate.toFixed(2)})`);
  }

  const control = [];
  for (const _round of rounds) control.push(await replay(baseline, HELD_OUT));
  const modeOf = (taskId: string) => (taskId.startsWith("status") ? "unverified_status" : "other");
  const arm = (name: "memory-on" | "memory-off", summaries: HeldOutEvalSummary[]) =>
    summaries.map((summary, i): MoatRoundResult => ({
      round: i + 1,
      arm: name,
      tasks: summary.results.map((r) => ({
        taskId: r.id, passed: r.proven, ...(r.proven ? {} : { failureMode: modeOf(r.id) })
      }))
    }));
  const posteriorOf = (id: string, count: PassCount) => ({
    id, source: id, sourceHash: id, generation: 0,
    posterior: betaPosteriorFromCounts(count.passed, count.total - count.passed)
  });
  const trend = scoreMoatCompounding( // (2)
    {
      rounds: [...arm("memory-on", rounds), ...arm("memory-off", control)],
      recurringFailureMode: "unverified_status"
    },
    {
      posterior: ({ onRN, offRN }) =>
        probBetter(posteriorOf("learned", onRN), posteriorOf("baseline", offRN), seededSampler(7))
    }
  );
  const { c1, c2, c3, c4 } = trend;
  lines.push(`trend: held-out ${c1.round1Rate.toFixed(2)} -> ${c1.roundNRate.toFixed(2)}, ` +
    `unverified_status ${c2.round1Count} -> ${c2.roundNCount}, ` +
    `baseline lift ${c3.memoryOffLift.toFixed(2)}, P ${c4.posterior.toFixed(2)}, ` +
    `proven ${trend.proven}`);

  const restored = rollback(agent, "v0", lineage); // (3)
  lines.push(`rollback to v0 would serve: "${restored.restoredSpec.instructions}"`);

  // One line per step of the loop, read from the run's own records, then what improved, the gate, the undo.
  const graded = store.read(agent.tenantScope, { agentId: agent.agentId })
    .filter((run) => typeof run.executedScore === "number");
  const passedRuns = graded.filter((run) => (run.executedScore ?? 0) >= 1).length;
  lines.push(`recorded: ${graded.length} graded runs (${passedRuns} pass, ` +
    `${graded.length - passedRuns} fail) on ${history.versions.map((v) => v.version).join(", ")}`);
  lines.push(`candidates: ${cycles.length} built: ` + cycles.map(({ n, candidate }) =>
    `cycle ${n} ${candidate.spec.changes.map((c) => c.kind).join("+")} ` +
    `${candidate.spec.fingerprint.slice(0, 12)}`).join(", "));
  lines.push("held-out replay: " + cycles.map(({ n, promotion: { evidence } }) => {
    const { active, candidate } = evidence.heldOut;
    const regressed = evidence.antiForgetting.regressedCapabilities;
    return `cycle ${n} ${active.passed}/${active.total} -> ${candidate.passed}/${candidate.total} ` +
      `(regressed capabilities ${regressed.length}${regressed.length ? `: ${regressed.join(", ")}` : ""})`;
  }).join(", "));
  lines.push("decisions: " + cycles.map(({ n, promotion }) => promotion.lineageNode !== undefined
    ? `cycle ${n} advance to ${promotion.lineageNode.id}`
    : `cycle ${n} refuse at ${promotion.evidence.stage} (${promotion.evidence.reasons[0]})`).join(", "));
  const prior = lineage.get(agent.activeVersion)?.parents[0] ?? agent.activeVersion;
  const undone = rollback(agent, prior, lineage); // a real rollback; `agent` still serves the latest
  lines.push(`rolled back: ${agent.activeVersion} -> ${undone.agent.activeVersion}`);

  const [first, last] = [rounds[0]!, rounds[rounds.length - 1]!];
  lines.push(`improved: ${agent.agentId} held-out pass rate ${first.passRate.toFixed(2)} -> ` +
    `${last.passRate.toFixed(2)} (${last.total} tasks, ${history.versions[0]!.version} -> ${agent.activeVersion})`);
  const gated = (cycles.find(({ promotion }) => promotion.lineageNode?.id === agent.activeVersion) ??
    cycles[cycles.length - 1])!.promotion;
  const { heldOut: g, robust: r, antiForgetting: af } = gated.evidence;
  const refused = cycles.filter(({ promotion }) => promotion.decision === "reject").length;
  lines.push(`gate: evaluatePromotion ${gated.decision === "promote" ? "pass" : "refuse"} for ` +
    `${gated.lineageNode?.id ?? `cycle ${cycles.length}`} (regressed capabilities ` +
    `${af.regressedCapabilities.length}, P(better) ${r.probCandidateBetter.toFixed(2)} ` +
    `${r.cleared ? ">=" : "<"} robustThreshold ${r.threshold}, ` +
    `held-out ${g.candidate.passed}/${g.candidate.total} vs ${g.active.passed}/${g.active.total}); ` +
    `${refused} of ${cycles.length} candidates refused`);
  lines.push(`rollback: rollback(agent, "${prior}", lineage) -> restores version ` +
    `${undone.restoredNode.id} (prior to ${agent.activeVersion})`);
  for (const line of lines) console.log(line);
  return { agent, store, lineage, history, trend, rounds, control, lines, cycles, undone };
}

if (process.argv[1] === import.meta.filename) await main();
