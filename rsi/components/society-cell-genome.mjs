// society-cell-genome - wild task-cell DNA, promotion gates, and merge rules.
//
// This is the cell-level layer under the society genome. A society can run many
// task cells at once; each cell may try multiple behavioral "DNA" variants, but
// a variant only replicates, merges, or promotes on external task evidence.
//
// Pure component: no I/O, no model calls, no git calls.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { wilsonInterval } from "./genome-evolution.mjs";

export const SOCIETY_CELL_GENOME_PROTOCOL = "omega-society-cell-genome/v0";

export const DEFAULT_CELL_VERSIONING_POLICY = Object.freeze({
  tools: "shared-no-git",
  cell: "git-versioned",
  society: "git-versioned",
  matrix: "git-versioned",
});

export const DEFAULT_WILD_CELL_VARIANTS = Object.freeze([
  {
    variant: "cartographer",
    dna: {
      roleBias: ["problem_framer", "code_localizer", "analyst"],
      reasoning: "map constraints and repo/task topology before acting",
      exploration: "broad-first",
      artifact: "task map plus smallest gradeable plan",
      memory: "retrieve generic patterns, never replay task answers",
      toolPolicy: "prefer existing tools before forging",
      strengths: ["localization", "task-tree-formation"],
      avoid: ["premature patching"],
    },
  },
  {
    variant: "surgeon",
    dna: {
      roleBias: ["patch_surgeon", "engineer", "test_runner"],
      reasoning: "make the smallest executable change and immediately verify",
      exploration: "depth-first",
      artifact: "patch plus command evidence",
      memory: "save reusable fix pattern only after execution",
      toolPolicy: "use shell/tests aggressively; forge only repeated mechanics",
      strengths: ["implementation", "execution-feedback"],
      avoid: ["large rewrites", "unverified claims"],
    },
  },
  {
    variant: "skeptic",
    dna: {
      roleBias: ["red_teamer", "reviewer", "numeric_auditor"],
      reasoning: "attack assumptions and search for false positives",
      exploration: "counterexample-first",
      artifact: "failure proof or no-regression proof",
      memory: "record anti-patterns and verifier traps",
      toolPolicy: "prefer independent checks over new tools",
      strengths: ["oracle-correctness", "regression-detection"],
      avoid: ["self-grading", "overfitting"],
    },
  },
  {
    variant: "toolsmith",
    dna: {
      roleBias: ["toolsmith", "dependency_mechanic", "environment_operator"],
      reasoning: "extract repeated mechanics into reusable instruments",
      exploration: "subroutine-mining",
      artifact: "tool candidate plus transfer canary",
      memory: "store capability summary and health counters",
      toolPolicy: "shared tools; tool DNA does not need per-cell git",
      strengths: ["tool-forging", "transfer"],
      avoid: ["task-specific one-off tools"],
    },
  },
  {
    variant: "librarian",
    dna: {
      roleBias: ["memory_curator", "evidence_librarian", "source_researcher"],
      reasoning: "distill reusable lessons without copying exact answers",
      exploration: "evidence-recall",
      artifact: "compact memory note with source and applicability",
      memory: "generic procedural memory, contamination guarded",
      toolPolicy: "search memory/tools before spending model turns",
      strengths: ["cross-task-transfer", "context-control"],
      avoid: ["memory replay", "answer leakage"],
    },
  },
  {
    variant: "integrator",
    dna: {
      roleBias: ["lead", "reviewer", "re_performer"],
      reasoning: "merge teammate artifacts into one pass@1 answer",
      exploration: "consensus-then-certify",
      artifact: "single final artifact with dissent resolved",
      memory: "write lessons only after certification",
      toolPolicy: "compose proven tools instead of adding new ones",
      strengths: ["mesh-coordination", "finalization"],
      avoid: ["endless offshoot work"],
    },
  },
  {
    variant: "minimalist",
    dna: {
      roleBias: ["problem_framer", "reviewer"],
      reasoning: "try the cheapest reversible route first",
      exploration: "budget-frugal",
      artifact: "one lean attempt plus stop condition",
      memory: "record only high-signal failures",
      toolPolicy: "no forge unless repeated across tasks",
      strengths: ["latency", "anti-thrash"],
      avoid: ["coordination overhead"],
    },
  },
]);

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanId(value, fallback = "cell") {
  return cleanText(value || fallback, 160)
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "") || fallback;
}

function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 20);
}

function clampInt(value, min, max, fallback = min) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function taskKeyOf(task, benchmark = "") {
  const bench = cleanId(benchmark || task?.benchmark || "task", "task");
  const id = cleanText(task && (task.id || task.taskId || task._file || task.name) || "task", 180).replace(/\.json$/i, "");
  return bench + ":" + cleanId(id, "task");
}

function variantDemandScore(variant, { benchmark = "", pipeline = [], brief = "" } = {}) {
  const bench = cleanId(benchmark, "task");
  const dna = variant && variant.dna || {};
  const roleBias = new Set((dna.roleBias || []).map(cleanId));
  const pipelineHits = (pipeline || []).filter((p) => roleBias.has(cleanId(p && p.roleId))).length;
  const text = cleanText(brief, 5000).toLowerCase();
  let score = pipelineHits * 4;
  if (bench === "swe" || bench === "tb2") {
    if (variant.variant === "surgeon") score += 4;
    if (variant.variant === "toolsmith") score += 3;
    if (variant.variant === "skeptic") score += 2;
  }
  if (bench === "arc") {
    if (variant.variant === "cartographer") score += 4;
    if (variant.variant === "skeptic") score += 3;
    if (variant.variant === "minimalist") score += 2;
  }
  if (/memory|recall|transcript|lesson/.test(text) && variant.variant === "librarian") score += 5;
  if (/tool|forge|dependency|install|environment/.test(text) && variant.variant === "toolsmith") score += 5;
  if (/final|certif|pass@1|integrat|merge/.test(text) && variant.variant === "integrator") score += 4;
  if (/bug|patch|test|repo|code/.test(text) && variant.variant === "surgeon") score += 4;
  return score;
}

function normalizeVariant(row, index, context) {
  const variant = cleanId(row && row.variant || ("variant_" + index), "variant");
  const dna = row && row.dna && typeof row.dna === "object" ? row.dna : {};
  return {
    protocol: SOCIETY_CELL_GENOME_PROTOCOL,
    id: "cell-" + cleanId(context.taskKey, "task") + "-" + variant + "-" + hash({ variant, dna, taskKey: context.taskKey }).slice(0, 8),
    variant,
    ordinal: index + 1,
    taskKey: context.taskKey,
    benchmark: context.benchmark,
    parentIds: [],
    status: "probe",
    dna: {
      roleBias: (dna.roleBias || []).map(cleanId).filter(Boolean).slice(0, 12),
      reasoning: cleanText(dna.reasoning, 240),
      exploration: cleanText(dna.exploration, 120),
      artifact: cleanText(dna.artifact, 240),
      memory: cleanText(dna.memory, 240),
      toolPolicy: cleanText(dna.toolPolicy, 240),
      strengths: (dna.strengths || []).map((x) => cleanId(x, "trait")).filter(Boolean).slice(0, 12),
      avoid: (dna.avoid || []).map((x) => cleanText(x, 120)).filter(Boolean).slice(0, 12),
    },
    versioning: { ...DEFAULT_CELL_VERSIONING_POLICY },
    promotion: defaultCellPromotionPolicy(),
  };
}

function assignVariantsToPipeline(variants = [], pipeline = []) {
  if (!variants.length || !Array.isArray(pipeline) || !pipeline.length) return [];
  return pipeline.map((step, index) => {
    const roleId = cleanId(step && step.roleId, "member");
    const hit = variants.find((v) => (v.dna?.roleBias || []).map(cleanId).includes(roleId));
    const chosen = hit || variants[index % variants.length];
    return {
      roleId,
      variantId: chosen.id,
      variant: chosen.variant,
      rule: hit ? "role-bias" : "round-robin",
    };
  });
}

export function defaultCellPromotionPolicy() {
  return {
    admissibleEvidence: ["oracle-verdict", "execution-test", "paired-parent-child-eval"],
    inadmissibleEvidence: ["member-claim", "self-report", "memory-replay"],
    minTrials: 4,
    minNewSolves: 1,
    maxRegressions: 0,
    rule: "promote only when external execution evidence shows new task skill without regressions",
    mergeRule: "merge only proven complementary DNA; child remains a proposal until the same gate passes",
  };
}

export function planWildCellGenomes({
  task = null,
  benchmark = "",
  brief = "",
  pipeline = [],
  variants = DEFAULT_WILD_CELL_VARIANTS,
  maxVariants = 6,
  env = {},
} = {}) {
  const taskKey = taskKeyOf(task, benchmark);
  const bench = cleanId(benchmark || task?.benchmark || "task", "task");
  const explicit = env && env.OMEGA_ORG_CELL_VARIANTS;
  const limit = clampInt(explicit ?? maxVariants, 1, 16, 6);
  const ranked = (variants || DEFAULT_WILD_CELL_VARIANTS)
    .filter(Boolean)
    .map((variant, index) => ({ variant, index, score: variantDemandScore(variant, { benchmark: bench, pipeline, brief }) }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .slice(0, limit)
    .map((row, index) => normalizeVariant(row.variant, index, { taskKey, benchmark: bench }));
  const assignments = assignVariantsToPipeline(ranked, pipeline);
  return {
    protocol: SOCIETY_CELL_GENOME_PROTOCOL,
    taskKey,
    benchmark: bench,
    variants: ranked,
    assignments,
    promotionPolicy: defaultCellPromotionPolicy(),
    mergePolicy: {
      requiresBothParentsPromotable: true,
      requiresComplementaryStrength: true,
      childStatus: "proposal",
      versioning: { ...DEFAULT_CELL_VERSIONING_POLICY },
    },
    rationale: "wild cell variants are probes inside one society; selection, merge, and promotion are evidence-gated",
  };
}

export function scoreCellGenomeFitness(stats = {}, { z = 1.96 } = {}) {
  const successes = Math.max(0, Math.floor(Number(stats.successes) || 0));
  const trials = Math.max(0, Math.floor(Number(stats.trials) || 0));
  const newSolves = Math.max(0, Math.floor(Number(stats.newSolves) || 0));
  const regressions = Math.max(0, Math.floor(Number(stats.regressions) || 0));
  const transferable = Math.max(0, Math.floor(Number(stats.transferableWins) || 0));
  const interval = wilsonInterval(successes, trials, z);
  const novelty = Math.min(0.2, newSolves * 0.04 + transferable * 0.03);
  const penalty = Math.min(0.4, regressions * 0.15);
  const score = trials > 0 ? Math.max(0, Math.min(1, interval.lo + novelty - penalty)) : 0;
  return {
    successes,
    trials,
    newSolves,
    regressions,
    transferableWins: transferable,
    passRate: trials ? successes / trials : 0,
    wilsonLo: interval.lo,
    wilsonHi: interval.hi,
    score: Number(score.toFixed(6)),
  };
}

export function decideCellGenomePromotion(challengerStats = {}, championStats = {}, opts = {}) {
  const policy = { ...defaultCellPromotionPolicy(), ...(opts.policy || {}) };
  const challenger = scoreCellGenomeFitness(challengerStats, opts);
  const champion = scoreCellGenomeFitness(championStats, opts);
  if (challenger.trials < policy.minTrials || champion.trials < policy.minTrials) {
    return { promote: false, reason: "insufficient external evidence", challenger, champion };
  }
  if (challenger.regressions > policy.maxRegressions) {
    return { promote: false, reason: "regressions exceed policy", challenger, champion };
  }
  if (challenger.newSolves < policy.minNewSolves && challenger.score <= champion.score) {
    return { promote: false, reason: "no new solve or score improvement", challenger, champion };
  }
  const margin = Math.max(0, Number(opts.margin) || 0);
  const separated = challenger.wilsonLo > champion.wilsonHi + margin;
  const usefulNovelty = challenger.newSolves >= policy.minNewSolves && challenger.score >= champion.score;
  return {
    promote: separated || usefulNovelty,
    reason: separated
      ? "challenger lower bound clears champion upper bound"
      : (usefulNovelty ? "new externally verified solve with no regression" : "no sample-aware separation"),
    challenger,
    champion,
  };
}

function unionText(a = [], b = [], max = 12) {
  const out = [];
  for (const x of [...(a || []), ...(b || [])]) {
    const s = cleanText(x, 140);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function unionIds(a = [], b = [], max = 12) {
  return unionText((a || []).map((x) => cleanId(x, "trait")), (b || []).map((x) => cleanId(x, "trait")), max);
}

export function mergeCellGenomes(parentA, parentB, { fitnessByCell = {}, minParentScore = 0.05 } = {}) {
  if (!parentA || !parentB) return { merge: false, reason: "two parents required", child: null };
  if (parentA.id === parentB.id) return { merge: false, reason: "cannot merge identical parent", child: null };
  const fitA = scoreCellGenomeFitness(fitnessByCell[parentA.id] || {});
  const fitB = scoreCellGenomeFitness(fitnessByCell[parentB.id] || {});
  if (fitA.score < minParentScore || fitB.score < minParentScore) {
    return { merge: false, reason: "both parents need positive external fitness", child: null, parentFitness: [fitA, fitB] };
  }
  const strengthsA = new Set(parentA.dna?.strengths || []);
  const strengthsB = new Set(parentB.dna?.strengths || []);
  const complementary = [...strengthsA].some((s) => !strengthsB.has(s)) || [...strengthsB].some((s) => !strengthsA.has(s));
  if (!complementary) {
    return { merge: false, reason: "parents do not add complementary DNA", child: null, parentFitness: [fitA, fitB] };
  }
  const taskKey = parentA.taskKey || parentB.taskKey || "task:unknown";
  const variant = cleanId(parentA.variant + "_x_" + parentB.variant, "merged");
  const child = {
    protocol: SOCIETY_CELL_GENOME_PROTOCOL,
    id: "cell-" + cleanId(taskKey, "task") + "-" + variant + "-" + hash({ parents: [parentA.id, parentB.id], variant }).slice(0, 8),
    variant,
    taskKey,
    benchmark: parentA.benchmark || parentB.benchmark || "task",
    parentIds: [parentA.id, parentB.id],
    status: "proposal",
    dna: {
      roleBias: unionIds(parentA.dna?.roleBias, parentB.dna?.roleBias, 12),
      reasoning: fitA.score >= fitB.score ? parentA.dna?.reasoning || "" : parentB.dna?.reasoning || "",
      exploration: parentA.dna?.exploration === parentB.dna?.exploration ? parentA.dna?.exploration || "" : "hybrid",
      artifact: fitA.score >= fitB.score ? parentA.dna?.artifact || "" : parentB.dna?.artifact || "",
      memory: "distill generic parent lessons; do not replay exact answers",
      toolPolicy: "share proven tools; child code remains git-versioned",
      strengths: unionIds(parentA.dna?.strengths, parentB.dna?.strengths, 16),
      avoid: unionText(parentA.dna?.avoid, parentB.dna?.avoid, 16),
    },
    versioning: { ...DEFAULT_CELL_VERSIONING_POLICY },
    promotion: defaultCellPromotionPolicy(),
  };
  return { merge: true, reason: "parents have positive complementary external fitness", child, parentFitness: [fitA, fitB] };
}

export function renderWildCellGenomePrompt(plan) {
  if (!plan || plan.protocol !== SOCIETY_CELL_GENOME_PROTOCOL) return "";
  const variants = (plan.variants || []).slice(0, 8).map((v, i) => {
    const dna = v.dna || {};
    return [
      String(i + 1) + ". " + v.variant + " DNA",
      "roles=" + (dna.roleBias || []).join(","),
      "reasoning=" + cleanText(dna.reasoning, 160),
      "artifact=" + cleanText(dna.artifact, 160),
      "strengths=" + (dna.strengths || []).join(","),
    ].join("; ");
  }).join("\n");
  const assignments = (plan.assignments || []).slice(0, 12).map((a) =>
    "- " + a.roleId + " uses " + a.variant + " DNA (" + a.rule + ")"
  ).join("\n");
  const p = plan.promotionPolicy || defaultCellPromotionPolicy();
  return [
    "WILD CELL GENOMES (" + SOCIETY_CELL_GENOME_PROTOCOL + ")",
    "Run diverse cell DNA as probes inside the same society. Do not treat a variant as promoted because it sounds good; promotion needs external oracle/test/paired-eval evidence.",
    variants ? "Available cell DNA probes:\n" + variants : "",
    assignments ? "Role DNA assignments:\n" + assignments : "",
    "Promotion gate: minTrials=" + p.minTrials + "; minNewSolves=" + p.minNewSolves + "; maxRegressions=" + p.maxRegressions + "; admissibleEvidence=" + p.admissibleEvidence.join(",") + ".",
    "Merge gate: merge only proven complementary DNA; child remains proposal until the same evidence gate passes.",
    "Versioning: tools=" + DEFAULT_CELL_VERSIONING_POLICY.tools + "; cell=" + DEFAULT_CELL_VERSIONING_POLICY.cell + "; society=" + DEFAULT_CELL_VERSIONING_POLICY.society + "; matrix=" + DEFAULT_CELL_VERSIONING_POLICY.matrix + ".",
  ].filter(Boolean).join("\n");
}

export function runSocietyCellGenomeSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ok " + name); } else { fail++; log.push("  fail " + name); } };
  const pipeline = [{ roleId: "code_localizer" }, { roleId: "patch_surgeon" }, { roleId: "test_runner" }, { roleId: "reviewer" }];
  const plan = planWildCellGenomes({ task: { benchmark: "swe", id: "bug" }, benchmark: "swe", brief: "patch repo bug and run tests", pipeline, maxVariants: 4 });
  ok("plan: protocol + bounded variants", plan.protocol === SOCIETY_CELL_GENOME_PROTOCOL && plan.variants.length === 4);
  ok("plan: SWE selects surgeon/tool/test-oriented DNA", plan.variants.some((v) => v.variant === "surgeon"));
  ok("plan: assigns cell DNA to pipeline roles", plan.assignments.some((a) => a.roleId === "patch_surgeon" && a.variant === "surgeon"));
  ok("plan: versioning keeps tools shared and cells git-versioned", plan.variants.every((v) => v.versioning.tools === "shared-no-git" && v.versioning.cell === "git-versioned"));
  const promote = decideCellGenomePromotion({ successes: 8, trials: 10, newSolves: 1, regressions: 0 }, { successes: 4, trials: 10, newSolves: 0, regressions: 0 }, { policy: { minTrials: 4 } });
  ok("promotion: externally better challenger promotes", promote.promote === true);
  const noisy = decideCellGenomePromotion({ successes: 2, trials: 3, newSolves: 1 }, { successes: 1, trials: 3 }, { policy: { minTrials: 4 } });
  ok("promotion: insufficient evidence holds", noisy.promote === false);
  const a = plan.variants.find((v) => v.variant === "surgeon") || plan.variants[0];
  const b = plan.variants.find((v) => v.variant !== a.variant) || plan.variants[1];
  const merged = mergeCellGenomes(a, b, { fitnessByCell: { [a.id]: { successes: 5, trials: 8, newSolves: 1 }, [b.id]: { successes: 4, trials: 8, transferableWins: 1 } } });
  ok("merge: positive complementary parents create proposal child", merged.merge === true && merged.child.status === "proposal" && merged.child.parentIds.length === 2);
  ok("render: prompt includes promotion, assignment, and merge gates", /Promotion gate/.test(renderWildCellGenomePrompt(plan)) && /Role DNA assignments/.test(renderWildCellGenomePrompt(plan)) && /Merge gate/.test(renderWildCellGenomePrompt(plan)));
  console.log("[society-cell-genome-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSocietyCellGenomeSelftest() ? 0 : 1;
}
