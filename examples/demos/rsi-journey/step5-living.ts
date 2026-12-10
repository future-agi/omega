// STEP 5 of 5 - Keep improving in production: the improved Brightdesk agent is deployed as a living agent
// (v0). It serves graded production runs; an improvement cycle builds a candidate from the graded failures;
// the candidate is replayed with v0 on held-out questions never served and is promoted to v1 only because it
// wins without losing anything v0 could do; v1 serves more graded runs; a candidate that would lose a
// capability is refused at the anti-forgetting gate; then the agent is rolled back to v0 exactly.
// Two candidates follow v1: the one the "too slow" complaints ask for, a REAL tool removal (its agent spec's
// tools field is emptied, so no tool is registered and the model cannot call one; the gate sees what the
// removal costs), then a DELIBERATELY regressing one, captioned as such, that withdraws the closed-account
// rule v1 learned, so the anti-forgetting gate is shown refusing a real regression.
//
// Shipped @omega/core only, wired as examples/demos/rsi-c does: deployAgent, AgentExperienceStore,
// runImprovementCycle, makeHeldOutReplayer, evaluatePromotion, rollback, getAgentImprovementHistory, runAgent.
import { createHash } from "node:crypto";
import {
  AgentExperienceStore,
  InMemoryTraceSink,
  applyAgentSpecModification,
  createLineageDag,
  deployAgent,
  deployedAgentToSpec,
  evaluatePromotion,
  getAgentImprovementHistory,
  makeHeldOutReplayer,
  rollback,
  runImprovementCycle,
  type AgentSpec,
  type BayesianSampler,
  type CandidateVersion,
  type DeployedAgent,
  type HeldOutEvalSummary,
  type HeldOutScorer,
  type HeldOutSlice,
  type RunOutput,
  type SolveFn,
  type SpecReplayer
} from "@omega/core";
import { BASE_TOOLS, HELD_OUT, answerText, grade, measure } from "./agent.ts";
import { AT, type StepContext, type StepReport } from "./journey.ts";
import { agentRun, nameVersion } from "./serve-mode.ts";
import { CLOSED_ACCOUNT_RULE, DAY_1, DAY_2, HELD_OUT_5, NEEDS_TOOL, NO_TOOLS_NOTE, WITHDRAW_CLOSED_RULE, type DeskCase } from "./step5-cases.ts";

const TENANT = "brightdesk";
/** The failure class of a closed-account question; its guard is the rule a candidate may add. */
const CLOSED = "closed_accounts";
/** The improvement cycle proposes a failure class's guard once the class has this many graded failures. */
const ERROR_CLASS_THRESHOLD = 2;

/**
 * The changed fields of a version's spec against another's, from the product's spec objects
 * (deployedAgentToSpec): an appended instruction text, or the whole new text, and the tools when they differ.
 */
export function specDiff(before: Pick<AgentSpec, "instructions" | "tools">, after: Pick<AgentSpec, "instructions" | "tools">): string[] {
  const out: string[] = [];
  if (after.instructions !== before.instructions) {
    out.push(after.instructions.startsWith(before.instructions)
      ? `+ instructions (appended): "${after.instructions.slice(before.instructions.length).trim()}"`
      : `~ instructions (rewritten): "${after.instructions}"`);
  }
  const a = before.tools ?? [];
  const b = after.tools ?? [];
  if (JSON.stringify(a) !== JSON.stringify(b)) out.push(`- tools [${a.join(", ")}]   + tools [${b.join(", ")}]`);
  return out;
}

/** A seeded sampler, so the gate's posterior draws repeat from run to run (as rsi-c's). */
function seededSampler(seed: number): BayesianSampler {
  let state = seed >>> 0;
  const next = () => (state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0);
  return { uniform: () => (next() + 1) / 2 ** 32 };
}

/** A short hash of what a version serves: its instructions and its tools. */
const versionHash = (spec: { readonly instructions: string; readonly tools?: readonly string[] }) =>
  createHash("sha256").update(JSON.stringify({ instructions: spec.instructions, tools: spec.tools ?? [] })).digest("hex").slice(0, 8);

const short = (version: string) => version.split("@").pop()!;
type Promotion = Awaited<ReturnType<typeof evaluatePromotion>>;

/**
 * The gate's decision on a candidate in one short phrase, used the same way on every line, in the RESULT and
 * on the end card: "promoted", "refused: no gain over v1", "refused: loses 5 cases v1 passes", ... It is read
 * from the gate's own evidence: the held-out scores, the stage that decided, the robust check's chance that
 * the candidate is better, and the cases the candidate's own replay lost.
 */
export function decisionPhrase(promotion: Pick<Promotion, "decision" | "evidence">, active: string, lostCases: readonly string[] = []): string {
  const { heldOut, antiForgetting, robust, stage, reasons } = promotion.evidence;
  const c = heldOut.candidate;
  const a = heldOut.active;
  const chance = `the chance it is better is ${robust.probCandidateBetter.toFixed(2)}, the gate needs ${robust.threshold}`;
  if (promotion.decision === "promote") return `promoted (${chance})`;
  if (stage === "anti-forgetting") {
    const lost = antiForgetting.regressedCapabilities;
    if (lostCases.length > 0) return `refused: loses ${lostCases.length} question${lostCases.length === 1 ? "" : "s"} ${active} passes`;
    return `refused: loses ${lost.length > 0 ? lost.join(", ") : `something ${active} passes`}`;
  }
  if (stage === "robust") {
    const better = c.passed * a.total > a.passed * c.total;
    if (!better) return c.passed * a.total < a.passed * c.total ? `refused: worse than ${active}` : `refused: no gain over ${active}`;
    return `refused: the gain is too small to trust (${chance})`;
  }
  if (stage === "materialise" && robust.cleared && antiForgetting.decision === "promote") {
    return `refused: it passed the gates, but the new version could not be built (${reasons[0] ?? stage})`;
  }
  return `refused: the gate could not score it (${reasons[0] ?? stage})`;
}

/** What the gate decided on a candidate and why: the held-out scores, then decisionPhrase(), then who serves. */
export function gateVerdict(promotion: Pick<Promotion, "decision" | "evidence">, active: string, lostCases: readonly string[] = []): string {
  const c = promotion.evidence.heldOut.candidate;
  const a = promotion.evidence.heldOut.active;
  const scores = c.passed * a.total === a.passed * c.total
    ? `held-out ${pct(c.passed, c.total)}, same as ${active}`
    : `held-out ${pct(c.passed, c.total)} vs ${active} ${pct(a.passed, a.total)}`;
  const phrase = decisionPhrase(promotion, active, lostCases);
  return `gate on the candidate: ${scores}: ${phrase}${promotion.decision === "promote" ? "" : `; ${active} keeps serving`}`;
}
const pct = (passed: number, total: number) => `${passed}/${total}`;
const perAnswer = (calls: number, answers: number) => (answers === 0 ? "0" : (calls / answers).toFixed(1));

/** The held-out slice: never served. The reference is the case id; the scorer grades with agent.ts grade(). */
const SLICE: HeldOutSlice = {
  tasks: HELD_OUT_5.map((c) => ({ id: c.id, question: c.question, reference: c.id, capability: c.capability }))
};
const BY_ID = new Map(HELD_OUT_5.map((c) => [c.id, c]));

/**
 * The journey's grade on a replayed answer. The solver hands over the answer text and the tools that ran
 * (from the run's tool results, not the model's words), so a deadline answer counts only with the deadline tool.
 */
const deskScorer: HeldOutScorer = (output, reference) => {
  const task = reference.kind === "answer" ? BY_ID.get(reference.gold) : undefined;
  if (task === undefined) return { pass: false, reward: 0, evidence: "no such held-out case" };
  let served: { text: string; tools: string[] };
  try {
    served = JSON.parse(output) as { text: string; tools: string[] };
  } catch {
    return { pass: false, reward: 0, evidence: `${task.id}: no answer` };
  }
  // grade() reads only the answer content and the ok tool results of a run.
  const pass = grade(task, { content: served.text, toolResults: served.tools.map((name) => ({ name, ok: true })) } as unknown as RunOutput);
  return { pass, reward: pass ? 1 : 0, evidence: `${task.id}: answer ${pass ? "has" : "lacks"} ${task.expect}` };
};

/**
 * The held-out replayer, remembering each version's result (as rsi-c's): the gate reuses it for the active
 * version. A task whose run threw (a model or transport error) stops the step, so an outage never reads as forgetting.
 */
function rememberingReplayer(
  inner: SpecReplayer, onReplay: (spec: AgentSpec, summary: HeldOutEvalSummary, reused: boolean) => void
): ((spec: AgentSpec, slice: HeldOutSlice) => Promise<HeldOutEvalSummary>) & { has(spec: AgentSpec, slice: HeldOutSlice): boolean } {
  // Each replay is kept as its promise, so a replay asked for while the same one is still running waits for it
  // (the gate starts both replays at once) instead of asking the model again.
  const seen = new Map<string, Promise<HeldOutEvalSummary>>();
  const keyOf = (spec: AgentSpec, slice: HeldOutSlice) => JSON.stringify([versionHash(spec), slice.tasks.map((t) => t.id)]);
  const replayer = async (spec: AgentSpec, slice: HeldOutSlice): Promise<HeldOutEvalSummary> => {
    const key = keyOf(spec, slice);
    const hit = seen.get(key);
    if (hit !== undefined) {
      const summary = await hit;
      onReplay(spec, summary, true);
      return summary;
    }
    const running = Promise.resolve(inner(spec, slice)).then((summary) => {
      const errored = summary.results.filter((r) => r.error !== undefined);
      if (errored.length > 0) throw new Error(`held-out replay: ${errored.length} run(s) hit an error, first ${errored[0]!.id}: ${errored[0]!.error}`);
      return summary;
    });
    seen.set(key, running);
    const summary = await running;
    onReplay(spec, summary, false);
    return summary;
  };
  return Object.assign(replayer, { has: (spec: AgentSpec, slice: HeldOutSlice) => seen.has(keyOf(spec, slice)) });
}

/**
 * The spec the gate scores a candidate with: core's evaluatePromotion materialises it the same way (the active
 * spec with the candidate's changes applied, at the proposal's time) before it replays it. Undefined when the
 * changes do not apply; the gate then rejects the candidate itself.
 */
function scoringSpec(active: AgentSpec, candidate: CandidateVersion): AgentSpec | undefined {
  try {
    const applied = applyAgentSpecModification(active, candidate.spec, {
      baseline: { "scoring-probe": { passed: false } },
      candidate: { "scoring-probe": { passed: true } },
      at: candidate.spec.proposedAt
    });
    return applied.decision === "promote" ? applied.spec : undefined;
  } catch {
    return undefined;
  }
}

export async function run(ctx: StepContext): Promise<StepReport> {
  const { relay, state } = ctx;
  const callsBefore = relay.calls;
  const extraTools = state.extraTools;
  /** The journey's spec (model, id) serving the instructions and tools of one version. */
  const specOf = (version: AgentSpec): AgentSpec => ({ ...state.spec, instructions: version.instructions, tools: [...(version.tools ?? [])] });

  // Deploy the improved agent as v0; the lineage DAG is the version store (its genesis node snapshots v0).
  let agent: DeployedAgent = deployAgent({
    agentId: state.spec.id ?? "brightdesk-support", tenantScope: TENANT, spec: state.spec.instructions, tools: state.spec.tools ?? [],
    successSignal: { kind: "explicit-reward" }, createdAt: AT
  });
  const v0 = deployedAgentToSpec(agent);
  const v0Hash = versionHash(v0);
  // Serve mode names each version the gate replays by its hash (its runs' titles); in-process nothing reads it.
  nameVersion(v0Hash, "v0");
  const store = new AgentExperienceStore();
  const lineage = createLineageDag();
  lineage.add({ id: "v0", parents: [], fitness: 0, summary: "genesis", meta: { spec: JSON.parse(JSON.stringify(v0)) } });

  /** Serve production questions on the active version; grade each run and record it with its executed score. */
  const serve = async (day: string, cases: readonly DeskCase[]) => {
    const version = agent.activeVersion;
    const measured = await measure(relay, `s5-serve-${day}`, specOf(deployedAgentToSpec(agent)), cases, extraTools);
    const failures: Record<string, number> = {};
    for (const [i, r] of measured.runs.entries()) {
      const task = cases[i]!;
      const classes = r.passed ? [] : [task.capability === "closed-accounts" ? CLOSED : `${task.capability}_miss`];
      for (const c of classes) failures[c] = (failures[c] ?? 0) + 1;
      if (task.complaint !== undefined) classes.push(task.complaint);
      store.append({
        agentId: agent.agentId, tenantScope: agent.tenantScope, version, input: task.question,
        outcome: r.passed ? "success" : "failure", executedScore: r.passed ? 1 : 0,
        metadata: { answer: answerText(r.output), weakness: { errorClasses: Object.fromEntries(classes.map((c) => [c, 1])) } },
        at: AT
      });
    }
    const passed = measured.runs.filter((r) => r.passed).length;
    const calls = measured.runs.reduce((sum, r) => sum + r.output.toolResults.length, 0);
    return { passed, total: cases.length, failures, calls, complaints: cases.filter((c) => c.complaint !== undefined).length };
  };

  /** Tool calls each version made on each held-out question of its replay (by version hash, then case id). */
  const toolCalls = new Map<string, Map<string, number>>();
  const callsOf = (hash: string) => [...(toolCalls.get(hash)?.values() ?? [])].reduce((sum, n) => sum + n, 0);
  // Only the tools a version's spec names are registered, so a version whose tools field is empty has none.
  const solverFor = (spec: AgentSpec): SolveFn => async (question, view) => {
    const registered = [...BASE_TOOLS, ...extraTools].filter((t) => (spec.tools ?? []).includes(t.name));
    // In-process, or on omega serve in serve mode (serve-mode.ts agentRun).
    const output = await agentRun(relay, `s5-heldout-${versionHash(spec)}/${view.id}`, specOf(spec), registered, question, { trace: new InMemoryTraceSink(), maxTurns: 6 });
    const hash = versionHash(spec);
    if (!toolCalls.has(hash)) toolCalls.set(hash, new Map());
    toolCalls.get(hash)!.set(view.id, output.toolResults.length);
    return { answer: JSON.stringify({ text: answerText(output), tools: output.toolResults.filter((r) => r.ok).map((r) => r.name) }) };
  };
  /** Each version the gate replays, and its results, so the step can see for itself what a candidate lost. */
  let replayed: { readonly hash: string; readonly tools: readonly string[]; readonly summary: HeldOutEvalSummary }[] = [];
  // The recording's progress line counts the answers in for the version being replayed (relay.work; terminal only).
  const inner = makeHeldOutReplayer(solverFor, deskScorer);
  /** Display labels for candidate hashes on the progress line (serve mode keeps nameVersion() separately). */
  const candidateLabels = new Map<string, string>();
  /** Set while the gate runs both replays at once: their shared counter is on the progress line instead. */
  let bothReplays = false;
  const counted: SpecReplayer = async (spec, slice) => {
    const hash = versionHash(spec);
    if (bothReplays) return inner(spec, slice);
    const who = hash === versionHash(deployedAgentToSpec(agent)) ? `serving ${short(agent.activeVersion)}` : (candidateLabels.get(hash) ?? "the candidate");
    const work = { what: `held-out replay of ${who}`, unit: "answers in", total: slice.tasks.length, done: () => toolCalls.get(hash)?.size ?? 0 };
    relay.work = work;
    try {
      return await inner(spec, slice);
    } finally {
      if (relay.work === work) relay.work = undefined;
    }
  };
  const replay = rememberingReplayer(counted, (spec, summary) => {
    replayed.push({ hash: versionHash(spec), tools: [...(spec.tools ?? [])], summary });
  });
  const sampler = seededSampler(42);

  /** One improvement cycle on everything recorded so far, with the operator's guard for each failure class. */
  const cycle = (guards: Record<string, string>) => runImprovementCycle({
    agent, store,
    deps: {
      dueDecider: () => ({ due: true }),
      criteria: { errorClassThreshold: ERROR_CLASS_THRESHOLD, instructionGuards: guards },
      proposedAt: AT,
      consolidateOptions: { now: AT, idFactory: (prefix, i) => `${prefix}_${i}` }
    }
  });
  /**
   * Replay the active version, mark what it passes as past-passing, and gate the candidate on it. With
   * removeTools, the candidate the gate replays is its spec with the tools field emptied: a REAL removal (no tool
   * is registered), made here because a spec change can only add. Such a candidate is never deployed unless the
   * gate promotes it, and the step requires that it does not.
   */
  const gate = async (candidate: CandidateVersion, removeTools: boolean, name: string, label = name) => {
    const activeHash = versionHash(deployedAgentToSpec(agent));
    const gateReplay: SpecReplayer = removeTools
      ? (spec, slice) => replay(versionHash(spec) === activeHash ? spec : { ...spec, tools: [] }, slice)
      : replay;
    const activeSpec = deployedAgentToSpec(agent);
    const activeReused = replay.has(activeSpec, SLICE);
    // The active version's replay and the candidate's are independent, so both run at once (the gate then finds
    // the candidate's replay done or under way). Their results are printed in the same order as before.
    const scoring = scoringSpec(activeSpec, candidate);
    const candidateSpec = scoring === undefined ? undefined : removeTools ? { ...scoring, tools: [] } : scoring;
    if (candidateSpec !== undefined) {
      nameVersion(versionHash(candidateSpec), name);
      candidateLabels.set(versionHash(candidateSpec), label);
    }
    const both = !activeReused && candidateSpec !== undefined && !replay.has(candidateSpec, SLICE);
    const work = both
      ? {
        what: `held-out replays of ${short(agent.activeVersion)} and ${label}`, unit: "answers in", total: 2 * SLICE.tasks.length,
        done: () => (toolCalls.get(activeHash)?.size ?? 0) + (toolCalls.get(versionHash(candidateSpec!))?.size ?? 0)
      }
      : undefined;
    if (work !== undefined) {
      bothReplays = true;
      relay.work = work;
    }
    // The candidate's early replay is not awaited on its own: the gate's own call for it gets its result or its error.
    const early = both ? replay(candidateSpec!, SLICE) : undefined;
    early?.catch(() => undefined);
    const active = await replay(activeSpec, SLICE).finally(async () => {
      await early?.catch(() => undefined);
      bothReplays = false;
      if (work !== undefined && relay.work === work) relay.work = undefined;
    });
    const passes = new Set(active.results.filter((r) => r.proven).map((r) => r.id));
    const heldOut: HeldOutSlice = { tasks: SLICE.tasks.map((t) => ({ ...t, pastPassing: passes.has(t.id) })) };
    replayed = [];
    const promotion = await evaluatePromotion({ agent, candidate, heldOut, deps: { replay: gateReplay, sampler, lineage, posteriorDraws: 4096, at: AT } });
    // The held-out tasks the active version passes and the candidate's own replay does not: what it would lose.
    const ownReplay = replayed.find((r) => r.hash !== activeHash);
    const own = ownReplay?.summary;
    const lost = own === undefined ? [] : [...passes].filter((id) => own.results.find((r) => r.id === id)?.proven !== true);
    const candidatePasses = new Set(own?.results.filter((r) => r.proven).map((r) => r.id) ?? []);
    return {
      promotion, pastPassing: passes.size, lost, activeReused, replayedCandidate: own !== undefined, candidateHash: ownReplay?.hash,
      candidateTools: ownReplay?.tools, activePasses: passes, candidatePasses
    };
  };
  const added = (candidate: CandidateVersion) =>
    candidate.spec.changes.flatMap((c) => (c.detail.kind === "append_instruction" ? [c.detail.sentence] : []));
  /** A version's tool calls on its held-out replay, when the gate replayed it. */
  const replayedCalls = (hash: string | undefined) => (hash === undefined ? undefined : callsOf(hash));
  const failText = (failures: Record<string, number>) =>
    Object.entries(failures).map(([k, n]) => `${n} on ${k.replace(/_miss$/, "").replace(/_/g, " ")}`).join(", ") || "none failed";

  // 1. v0 serves production; each run is graded and recorded. One line first says what the step does.
  await ctx.say("this step deploys the step-4 agent as living agent v0 (a served version that logs graded answers), " +
    "then promotes improvements, refuses regressions, and tests rollback");
  await ctx.say(`day 1: v0 serves ${DAY_1.length} production questions; each answer is graded and recorded`);
  const day1 = await serve("day1", DAY_1);
  const recorded1 = store.successRate(agent.tenantScope, agent.agentId);
  await ctx.say(`day 1: ${pct(day1.passed, day1.total)} passed; failed ${failText(day1.failures)}`);

  // 2. The improvement cycle builds a candidate from the graded failures.
  const first = cycle({ [CLOSED]: CLOSED_ACCOUNT_RULE });
  if (first === null) throw new Error("the improvement cycle built no candidate from the graded failures");
  const added1 = added(first);
  await ctx.say(`improvement cycle read ${recorded1.graded - recorded1.passed} graded failures and built a candidate adding Brightdesk's closed-account rule`);
  await ctx.say(`rule author: supplied by the operator for closed-account failures (applied at ${ERROR_CLASS_THRESHOLD}+ failures; day 1 had ${day1.failures[CLOSED] ?? 0})`);

  // 3. Held-out replay: the candidate must win without losing anything v0 passes.
  const needTool = SLICE.tasks.filter((t) => NEEDS_TOOL.has(BY_ID.get(t.id)!.capability)).map((t) => t.id);
  await ctx.say(`gate replays v0 and candidate on ${SLICE.tasks.length} held-out questions (${HELD_OUT.length} from steps 1-4 + ${SLICE.tasks.length - HELD_OUT.length} closed-account, never served)`);
  await ctx.say(`${needTool.length} need a tool (fact is in no instruction): ${needTool.join(", ")}`);
  const g1 = await gate(first, false, "v1", "closed-account candidate");
  const e1 = g1.promotion.evidence;
  const promoted = g1.promotion.decision === "promote" && g1.promotion.lineageNode !== undefined;
  const phrase1 = decisionPhrase(g1.promotion, "v0", g1.lost);
  if (promoted) agent = rollback(agent, g1.promotion.lineageNode!.id, lineage).agent;
  const v1 = agent.activeVersion;
  const v1Spec = deployedAgentToSpec(agent);
  const v1Hash = versionHash(v1Spec);
  const lost1 = e1.antiForgetting.regressedCapabilities;
  await ctx.say(`held-out replay: candidate ${pct(e1.heldOut.candidate.passed, e1.heldOut.candidate.total)}, ` +
    `v0 ${pct(e1.heldOut.active.passed, e1.heldOut.active.total)}, ${lost1.length === 0 ? `all ${g1.pastPassing} v0 passes kept` : `would lose ${lost1.join(", ")}`}`);
  await ctx.say(`gate: ${phrase1}${promoted ? `; it now serves as ${short(v1)}` : ""}`);
  if (promoted) {
    await ctx.say(`${e1.robust.probCandidateBetter.toFixed(2)} is the gate's estimate, from the held-out replay, of how likely the candidate ` +
      `really is better than v0; it promotes only at ${e1.robust.threshold} or more`);
  }
  if (!promoted) throw new Error(`the candidate was ${phrase1}`);
  // The promoted change, from the product's spec objects: v1 against v0, changed fields only.
  const diff1 = specDiff(v0, v1Spec);
  await ctx.say(`${short(v1)}'s change against v0 (changed fields only): ${diff1.join("; ") || "none"}` +
    `${JSON.stringify(v0.tools ?? []) === JSON.stringify(v1Spec.tools ?? []) ? "; tools unchanged" : ""}`);

  // 4. The promoted version serves the next production runs: another batch, not the same questions.
  const day2 = await serve("day2", DAY_2);
  await ctx.say(`on day 2, ${short(v1)} served ${day2.total} other graded questions: ${pct(day2.passed, day2.total)} passed (v0 had ${pct(day1.passed, day1.total)} on day 1; different batches)`);
  await ctx.say(`${short(v1)} made ${perAnswer(day2.calls, day2.total)} tool calls per answer on day 2 (v0 on day 1, other questions: ${perAnswer(day1.calls, day1.total)})`);
  await ctx.say(`${day2.complaints} day-2 answer${day2.complaints === 1 ? "" : "s"} carry a scripted demo complaint ("slow answer"), triggering the next candidate`);

  // 5. A candidate built from the day-2 complaints that drops its tools to save calls: a REAL tool removal, gated like any other.
  await ctx.continued(`${short(v1)} serves; next, a candidate that drops its tools`);
  await ctx.say(`promotion context: ${short(v1)} promoted from v0 (held-out ${pct(e1.heldOut.active.passed, e1.heldOut.active.total)} -> ${pct(e1.heldOut.candidate.passed, e1.heldOut.candidate.total)}, ${lost1.length} lost; added closed-account rule)`);
  const second = cycle({ slow: NO_TOOLS_NOTE });
  if (second === null) throw new Error("the improvement cycle built no candidate from the complaints");
  const added2 = added(second);
  const v1Tools = v1Spec.tools ?? [];
  await ctx.say(`a candidate that drops its tools to save calls: its agent spec's tools field is [] (${short(v1)}'s: [${v1Tools.join(", ")}]), ` +
    "so the model cannot call one");
  await ctx.say("spec changes only add, so the demo empties the tools list; the cycle adds a note saying it has no tools");
  const g2 = await gate(second, true, "no-tools-candidate", "no-tools candidate");
  const e2 = g2.promotion.evidence;
  const regressed = e2.antiForgetting.regressedCapabilities;
  const refused = g2.promotion.decision === "reject" && e2.stage === "anti-forgetting";
  const phrase2 = decisionPhrase(g2.promotion, short(agent.activeVersion), g2.lost);
  await ctx.say(g2.activeReused
    ? `gate replays the candidate on ${SLICE.tasks.length} held-out questions (${short(v1)}'s earlier answers are reused: same version)`
    : `gate replays the candidate and ${short(v1)} on the ${SLICE.tasks.length} held-out questions`);
  const candidateCalls = replayedCalls(g2.candidateHash);
  await ctx.say(`tool calls on the ${SLICE.tasks.length} held-out questions: candidate ${candidateCalls ?? "?"}, ${short(v1)} ${callsOf(v1Hash)}`);
  const lostNeedTool = g2.lost.filter((id) => needTool.includes(id));
  // The questions that need a tool and are not lost: passed with no tool (the answer held the fact anyway), or v1 fails them too.
  const keptNeedTool = needTool.filter((id) => !lostNeedTool.includes(id));
  const keptWhy = keptNeedTool.map((id) => g2.candidatePasses.has(id)
    ? `${id} (passed with no tool: its answer holds "${BY_ID.get(id)!.expect}")`
    : `${id} (${short(v1)} fails it too, so there is nothing to lose)`);
  if (g2.candidateHash === undefined) await ctx.say("the gate did not replay this candidate, so its tool use was not measured");
  else {
    if (lostNeedTool.length > 0) await ctx.say(`it loses ${lostNeedTool.length} of the ${needTool.length} questions that need a tool: ${lostNeedTool.join(", ")}`);
    if (keptWhy.length > 0) await ctx.say(`${lostNeedTool.length > 0 ? "it does not lose" : `it loses none of the ${needTool.length} questions that need a tool`}: ${keptWhy.join("; ")}`);
  }
  await ctx.say(gateVerdict(g2.promotion, short(agent.activeVersion), g2.lost));
  const servingAfterRefusal = agent.activeVersion;

  // 5b. A DELIBERATELY regressing candidate, to show the gate refusing a real regression: the operator's
  // guard for the same complaints withdraws the closed-account rule v1 learned.
  const third = cycle({ slow: WITHDRAW_CLOSED_RULE });
  if (third === null) throw new Error("the improvement cycle built no deliberately regressing candidate");
  const added3 = added(third);
  await ctx.say(`a DELIBERATELY regressing candidate, to show the gate: it takes back the closed-account rule ${short(v1)} learned`);
  await ctx.say(`it adds: "${WITHDRAW_CLOSED_RULE.split(":")[0]}"`);
  const versionsBefore = lineage.nodes().length;
  const g3 = await gate(third, false, "regressing-candidate", "regressing candidate");
  const versionsAdded = lineage.nodes().length - versionsBefore;
  const e3 = g3.promotion.evidence;
  const regressed3 = e3.antiForgetting.regressedCapabilities;
  const refused3 = g3.promotion.decision === "reject" && e3.stage === "anti-forgetting";
  const phrase3 = decisionPhrase(g3.promotion, short(agent.activeVersion), g3.lost);
  await ctx.say(gateVerdict(g3.promotion, short(agent.activeVersion), g3.lost));
  if (g3.lost.length > 0) await ctx.say(`the ${g3.lost.length} question${g3.lost.length === 1 ? "" : "s"} it would lose: ${g3.lost.join(", ")}`);
  const servingAfterRegression = agent.activeVersion;
  const gained = `the version store gained ${versionsAdded} version${versionsAdded === 1 ? "" : "s"}`;
  await ctx.say(refused3
    ? `${short(servingAfterRegression)} keeps serving: a refused candidate is never deployed (${gained})`
    : `the gate did NOT refuse it (${phrase3}); the active version is ${short(servingAfterRegression)} (${gained})`);

  // 6. A DEMONSTRATION of rollback: nothing went wrong; an operator rolls back on purpose, then restores v1.
  const history = getAgentImprovementHistory({ agent, store, lineage });
  const from = agent.activeVersion;
  const fromHash = versionHash(deployedAgentToSpec(agent));
  await ctx.say(`now an operator rolls back on purpose, to show that it works (a DEMONSTRATION: nothing went wrong)`);
  await ctx.say(`before: ${short(from)} serves, instructions and tools hash ${fromHash}`);
  const restored = rollback(agent, "v0", lineage);
  agent = restored.agent;
  const restoredHash = versionHash(restored.restoredSpec);
  const exact = agent.activeVersion === "v0" && agent.spec === v0.instructions && JSON.stringify(agent.tools) === JSON.stringify(v0.tools) &&
    restored.restoredSpec.instructions === v0.instructions && restoredHash === v0Hash;
  await ctx.say(`rolled back ${short(from)} -> ${agent.activeVersion}: hash ${restoredHash} ${restoredHash === v0Hash ? "=" : "!="} v0's ${v0Hash}${exact ? ", an exact restore" : ", NOT exact"}`);
  const back = rollback(agent, g1.promotion.lineageNode!.id, lineage);
  agent = back.agent;
  const backHash = versionHash(back.restoredSpec);
  const backExact = short(agent.activeVersion) === short(v1) && backHash === v1Hash && agent.spec === v1Spec.instructions;
  await ctx.say(`then restored ${short(v1)}: hash ${backHash} ${backHash === v1Hash ? "=" : "!="} ${short(v1)}'s ${v1Hash}${backExact ? "" : ", NOT exact"}; ` +
    `the run ends serving ${short(agent.activeVersion)}`);

  const calls = relay.calls - callsBefore;
  const graded = store.successRate(agent.tenantScope, agent.agentId).graded;
  state.gates.push({ step: 5, gate: "promotion gate, closed-account candidate", decision: promoted ? "passed" : "refused", ...(promoted ? {} : { why: phrase1.split(" (")[0]!.replace(/^refused: /, "") }) });
  state.gates.push({ step: 5, gate: "promotion gate, no-tools candidate", decision: g2.promotion.decision === "promote" ? "passed" : "refused", ...(g2.promotion.decision === "promote" ? {} : { why: phrase2.split(" (")[0]!.replace(/^refused: /, "") }) });
  state.gates.push({ step: 5, gate: "promotion gate, deliberately regressing candidate", decision: refused3 ? "refused" : "passed", why: phrase3.split(" (")[0]!.replace(/^refused: /, "") });
  state.rollback = `${exact && backExact ? "exact" : "NOT exact"}: ${short(from)} (hash ${fromHash}) -> v0 (hash ${restoredHash} ${restoredHash === v0Hash ? "=" : "!="} v0's ${v0Hash}) -> ${short(agent.activeVersion)} (hash ${backHash}); ends serving ${short(agent.activeVersion)}`;

  const checks = {
    servedAndGraded: recorded1.graded === DAY_1.length && graded === DAY_1.length + DAY_2.length && day1.passed < day1.total,
    candidateFromFailures: added1.includes(CLOSED_ACCOUNT_RULE),
    promotedNoLoss: promoted && lost1.length === 0 && g1.pastPassing > 0 && short(v1) === "v1",
    // The second candidate is not promoted (its spec has no tools, so it is never deployed), and a candidate
    // that loses a capability is refused at the anti-forgetting gate. Which held-out cases it loses is the
    // model's (one may hold the fact without a tool); the lines above say which, and why any is kept.
    // The gate ran on the candidate (an outage or a replay mismatch rejects at "materialise", and is no refusal).
    secondCandidateGated: g2.replayedCandidate && e2.stage !== "materialise" && e2.error === undefined && added2.includes(NO_TOOLS_NOTE),
    // The "too slow" candidate is a real tool removal: the spec the gate replayed has no tools, and it made 0 tool calls.
    secondCandidateHasNoTools: g2.candidateTools !== undefined && g2.candidateTools.length === 0 && candidateCalls === 0,
    secondCandidateNotPromoted: g2.promotion.decision !== "promote",
    // A candidate whose own replay loses a task the active version passes is refused at the anti-forgetting gate.
    regressingRefusedAtAntiForgetting: g2.lost.length === 0 || (refused && regressed.length > 0),
    v1StillServing: servingAfterRefusal === v1 && servingAfterRegression === v1 && versionsAdded === 0,
    // The deliberately regressing candidate loses held-out cases v1 passes, and the anti-forgetting gate refuses it.
    deliberateRegressionRefused: added3.includes(WITHDRAW_CLOSED_RULE) && g3.replayedCandidate && g3.lost.length > 0 && refused3 && regressed3.length > 0,
    rollbackExact: exact,
    // The demonstration ends where it began: v1 serves again, with v1's exact instructions and tools.
    restoredV1: backExact
  };
  return {
    ok: Object.values(checks).every(Boolean),
    result: `${short(v1)} promoted (${lost1.length} lost); no-tools candidate ${phrase2.split(" (")[0]}; ` +
      `deliberately regressing candidate ${refused3 ? phrase3.split(" (")[0] : `NOT refused (${phrase3})`}; rollback demonstration ${exact && backExact ? "exact" : "NOT exact"}, ends on ${short(agent.activeVersion)}`,
    checks,
    data: {
      production: { v0: { passed: day1.passed, total: day1.total }, v1: { passed: day2.passed, total: day2.total } },
      promotedDiff: diff1,
      // v0's and v1's instructions and tools, as the product's spec objects hold them (serve mode pushes them as prompt versions).
      versions: { v0: { instructions: v0.instructions, tools: [...(v0.tools ?? [])] }, v1: { instructions: v1Spec.instructions, tools: [...(v1Spec.tools ?? [])] } },
      activeReused: { second: g2.activeReused, third: g3.activeReused },
      promotion: { decision: g1.promotion.decision, stage: e1.stage, candidate: e1.heldOut.candidate, active: e1.heldOut.active, pastPassing: g1.pastPassing, lost: lost1.length, probBetter: e1.robust.probCandidateBetter, version: v1 },
      refusal: { phrase: phrase2, decision: g2.promotion.decision, stage: e2.stage, regressed, lost: g2.lost, candidate: e2.heldOut.candidate, active: e2.heldOut.active, servingAfter: servingAfterRefusal },
      deliberateRegression: { phrase: phrase3, decision: g3.promotion.decision, stage: e3.stage, regressed: regressed3, lost: g3.lost, candidate: e3.heldOut.candidate, active: e3.heldOut.active, servingAfter: servingAfterRegression },
      rollback: { from, fromHash, v0Hash, restoredHash, exact, backHash, v1Hash, backExact, endsOn: agent.activeVersion },
      toolCalls: { candidate: replayedCalls(g2.candidateHash), candidateTools: g2.candidateTools, active: callsOf(v1Hash), activeTools: v1Tools, needTool, lostNeedTool, keptNeedTool, day2PerAnswer: perAnswer(day2.calls, day2.total) },
      history: history.versions.map((v) => ({ version: v.version, passed: v.score.passed, graded: v.score.graded })),
      modelCalls: calls
    }
  };
}
