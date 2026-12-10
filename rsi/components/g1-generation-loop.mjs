#!/usr/bin/env node
// g1-generation-loop - one generation of a headless self-improvement loop on a learned text block.
//
// RESEARCH: this is the variation / selection / recombination round of packages/core (evolutionary-round.ts:
// variants are kept only when they beat their parent; recombination.ts: a merged child is kept only if it beats BOTH
// parents, Fisher-Muller 1932, Holland 1975) with Omega's shipped promotion rule in place of a scalar fitness:
// newSolvesVerdict (population-selection.mjs), McNemar's discordant-pair logic with an absolute floor, imported
// unchanged. Pairs are (task id, seed). A trial row is recorded as pass, fail, timeout_arm, cap_arm, infra or invalid;
// a value outside the six, or none, is a contract drift and stops the generation at once (nothing is counted as
// invalid in its place). Only pass and fail are verdicts. A row without a verdict drops its pair from
// BOTH sides, as selectionFromLedger drops no-data rows, so a candidate that runs out of time is neither credited nor
// blamed, and the row keeps its value as the cause of the drop. When no pair is left the verdict is "insufficient",
// and candidate-only evidence never promotes.
// Variation is reflective, as in Reflexion (2023) and GEPA (2025): one proposer reads failed conversations with
// their evaluations, a second contrasts a passed conversation with a failed one; both answer with a few edit
// operations on numbered rules, not a rewrite, so replies stay short and the edit is applied deterministically. A
// block already measured (or queued) in this generation is not measured again: a trial is not deterministic, so a
// repeat is a second draw of noise, not a new hypothesis, and it would spend budget. Repeats are counted by kind: the
// incumbent itself, a block of the same round, or a block of an earlier round.
// The minibatch is a fixed set of pairs per generation chosen by a sha256 ordering keyed on the generation, so it is
// deterministic and rotates across generations. Every number here is frozen before any canary and none was chosen
// from an outcome on any benchmark task.
// When a cap error ends a round, onCapMidRound decides what the generation keeps: keep-incumbent (the default) keeps
// the incumbent as it stood when the round began; keep-passed-candidate keeps, among the candidates of that round that
// were fully measured and passed the rule against that incumbent (a merge child only when kept), the first by rank(),
// the loop's own ranking and tie-break (more new solves b, then fewer code points, then proposal order), and the
// incumbent when there is none. Nothing half measured is ever kept, and without a cap the two values run the same
// generation. A generation a cap ended says so in plain fields, in its result and its stop line: capRound {round,
// proposed, fullyMeasured, kept}, the round the cap fell in (0 while the first incumbent was being measured), the
// candidates that round produced to measure (a merge child once made), how many of them were fully measured before
// the cap, and "candidate" (rank()'s first among the fully measured, passed ones only) or "incumbent". Without a cap
// there is no capRound.
//
// Pure: trial and chat are injected; no file system, environment, clock or randomness. A component in the sense of
// rsi/CODING_GUIDELINES.md, with a --selftest that covers the helpers (loop behaviour is tested through the dev
// stub in g1-generation-loop.test.mjs, because trial answers may come only from listed dev tasks or the fake adapter).

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { newSolvesVerdict } from "../components/population-selection.mjs";
import { codePointLength, normalizeBlock, pythonStrip, scrubChatText } from "./g1-learned-block.mjs";

export const G1_GENERATION_LOOP_PROTOCOL = "omega-g1-generation-loop/v3";
export const G1_SEEDS = Object.freeze([5, 6, 7, 8]);
export const G1_SETTINGS = Object.freeze({
  tasksPerBatch: 4,
  seedsPerTask: 2,
  proposers: 2,
  roundBound: 8,
  maxEditsPerReply: 3,
  mergeMaxEdits: 6,
  proposerMaxTokens: 1200,
  mergeMaxTokens: 1500,
  maxFailuresShown: 3,
  transcriptMaxCodePoints: 4000,
  feedbackMaxCodePoints: 1500,
  stopWhenIncumbentHasNoFailedPair: true,
  onCapMidRound: "keep-incumbent",
});
export const ON_CAP_MID_ROUND = Object.freeze(["keep-incumbent", "keep-passed-candidate"]);
export const RECORDED_VALUES = Object.freeze(["pass", "fail", "timeout_arm", "cap_arm", "infra", "invalid"]);
export const NO_DATA_CAUSES = Object.freeze(["timeout_arm", "cap_arm", "infra", "invalid"]);
/** The reason of the stop when a trial result's recorded value is outside the six or missing. */
export const RECORDED_VALUE_REASON = "recorded-value-outside-contract";
export const BLOCK_RULE_SENTENCE = "Do not mention names, ids or order numbers.";

/** The frozen settings as G1-SETTINGS prints them, whole: every value above, the seeds, and the onCapMidRound used. */
export function printedSettings(onCapMidRound = G1_SETTINGS.onCapMidRound) {
  const { tasksPerBatch, seedsPerTask, ...rest } = G1_SETTINGS;
  return { tasksPerBatch, seedsPerTask, seeds: [...G1_SEEDS], ...rest, onCapMidRound };
}

/** A trial result's recorded value when it is one of RECORDED_VALUES; null when it is missing or outside the six. */
export function recordedValueOf(result) {
  const value = result && typeof result === "object" ? result.recorded : undefined;
  return RECORDED_VALUES.includes(value) ? value : null;
}

// The error a recorded value outside the six (or none) stops the generation with. The value itself is never repeated.
function recordedValueError(result) {
  const value = result && typeof result === "object" ? result.recorded : undefined;
  const error = new Error(value === undefined || value === null ? "a trial result has no recorded value" : "a trial result's recorded value is not one of the six");
  error.reason = RECORDED_VALUE_REASON;
  return error;
}

/**
 * droppedPairs with nothing dropped: rows without a verdict, counted under rows, split by the side of the trial that
 * produced them (championOnly: the incumbent's; candidateOnly: a candidate's, a merge child's included), each side
 * split by cause. A row comes from one trial, so there is no "both" side; a pair dropped on both sides is counted in
 * droppedPairComparisons.
 */
export function emptyDroppedPairs() {
  const side = () => ({ rows: 0, timeout_arm: 0, cap_arm: 0, infra: 0, invalid: 0 });
  return { rows: 0, championOnly: side(), candidateOnly: side() };
}

const INTRO = "You improve a short block of guidance that is appended to an assistant's instructions. The assistant works through conversations and may use tools.";
const RULES_TEXT = [
  "Rules for the guidance you write:",
  "- Write general guidance that helps in many conversations, not facts about one conversation.",
  "- " + BLOCK_RULE_SENTENCE,
  "- Keep each rule to one sentence.",
].join("\n");
const formatText = (maxEdits) => [
  "Reply with at most " + maxEdits + " lines and nothing else. Each line is one of:",
  "ADD: <a new rule>",
  "REPLACE <number>: <the new text of an existing rule>",
  "DELETE <number>",
  "where <number> is the number of an existing rule in the current block.",
].join("\n");

export const SYSTEM_PROMPTS = Object.freeze({
  failures: [
    INTRO,
    "Below are conversations the assistant failed, each with its evaluation. Propose small edits to the block so that the assistant avoids these mistakes in future conversations of the same kind.",
    "",
    RULES_TEXT,
    "",
    formatText(G1_SETTINGS.maxEditsPerReply),
  ].join("\n"),
  contrast: [
    INTRO,
    "Below are two conversations, each with its evaluation: the assistant passed the first and failed the second. Find the difference in behaviour that made the failure, and propose small edits to the block so that the assistant behaves as in the passed conversation.",
    "",
    RULES_TEXT,
    "",
    formatText(G1_SETTINGS.maxEditsPerReply),
  ].join("\n"),
  merge: [
    "You merge two versions of a short block of guidance that is appended to an assistant's instructions. Each version did better than the block it came from.",
    "Version A is shown as numbered rules and version B follows. Propose edits to version A that bring in the useful rules of version B that A lacks, and keep what made A better.",
    "",
    RULES_TEXT,
    "",
    formatText(G1_SETTINGS.mergeMaxEdits),
  ].join("\n"),
});

const sha256hex = (text) => createHash("sha256").update(String(text), "utf8").digest("hex");
const compare = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
const letter = (i) => String.fromCharCode(65 + i);
const MARKER_LINE = /^\s*task[ _-]?id\b/i;
const LIST_PREFIX = "(?:[-*\\u2022]\\s*|\\d+[.)]\\s*)?";
const ADD_LINE = new RegExp("^" + LIST_PREFIX + "ADD\\s*:\\s*(.*)$", "i");
const REPLACE_LINE = new RegExp("^" + LIST_PREFIX + "REPLACE\\s*#?(\\d+)\\s*:\\s*(.*)$", "i");
const DELETE_LINE = new RegExp("^" + LIST_PREFIX + "DELETE\\s*#?(\\d+)\\s*\\.?$", "i");
const QUOTED = /^(["'`])([\s\S]*)\1$/;

/** The kind of a prompt this loop built ("failures", "contrast" or "merge"), or null. */
export function promptKindOf(messages) {
  const system = Array.isArray(messages) && messages[0] && messages[0].role === "system" ? messages[0].content : null;
  for (const [kind, text] of Object.entries(SYSTEM_PROMPTS)) if (system === text) return kind;
  return null;
}

export function pairKey(taskId, seed) {
  return JSON.stringify([String(taskId), Number(seed)]);
}

/**
 * The generation's minibatch: tasks ordered by sha256("g1-minibatch-task|<g>|<id>"), the first tasksPerBatch kept;
 * for each, seeds ordered by sha256("g1-minibatch-seed|<g>|<id>|<seed>"), the first seedsPerTask kept, ascending.
 * Returns what it left out, so a reader can see the coverage.
 */
export function chooseMinibatch({ generation, taskIds, tasksPerBatch = G1_SETTINGS.tasksPerBatch, seedsPerTask = G1_SETTINGS.seedsPerTask } = {}) {
  const ids = [...new Set((Array.isArray(taskIds) ? taskIds : []).map(String))];
  const chosen = ids
    .map((id) => ({ id, rank: sha256hex("g1-minibatch-task|" + generation + "|" + id) }))
    .sort((a, b) => compare(a.rank, b.rank) || compare(a.id, b.id))
    .slice(0, Math.max(0, tasksPerBatch))
    .map((entry) => entry.id);
  const perTask = Math.min(Math.max(0, seedsPerTask), G1_SEEDS.length);
  const pairs = [];
  for (const id of chosen) {
    const seeds = G1_SEEDS
      .map((seed) => ({ seed, rank: sha256hex("g1-minibatch-seed|" + generation + "|" + id + "|" + seed) }))
      .sort((a, b) => compare(a.rank, b.rank) || a.seed - b.seed)
      .slice(0, perTask)
      .map((entry) => entry.seed)
      .sort((a, b) => a - b);
    for (const seed of seeds) pairs.push({ taskId: id, seed });
  }
  return { pairs, dropped: { tasks: ids.length - chosen.length, seedsPerTask: G1_SEEDS.length - perTask } };
}

function verdictOf(rows, k) {
  const row = rows.get(k);
  return row && (row.recorded === "pass" || row.recorded === "fail") ? row.recorded : null;
}

// The cause of a row without a verdict: its recorded value when it is one of the four, otherwise invalid (no row at all;
// the loop itself never builds a row outside the six).
function causeOf(rows, k) {
  const row = rows.get(k);
  return row && NO_DATA_CAUSES.includes(row.recorded) ? row.recorded : "invalid";
}

/**
 * Omega's paired no-regression rule over two sets of rows (Map pairKey -> {recorded}). Pairs where either side has no
 * verdict are dropped from both sides and counted by the side that had no data ("champion" is the reference side);
 * `drops` lists each dropped pair with the cause on each side (null on a side that had a verdict).
 */
export function pairedVerdict(championRows, candidateRows) {
  const champion = championRows instanceof Map ? championRows : new Map();
  const candidate = candidateRows instanceof Map ? candidateRows : new Map();
  const dropped = { championOnly: 0, candidateOnly: 0, both: 0 };
  const drops = [];
  const championSolved = new Set();
  const candidateSolved = new Set();
  let paired = 0;
  for (const k of new Set([...champion.keys(), ...candidate.keys()])) {
    const a = verdictOf(champion, k);
    const b = verdictOf(candidate, k);
    if (a && b) {
      paired += 1;
      if (a === "pass") championSolved.add(k);
      if (b === "pass") candidateSolved.add(k);
      continue;
    }
    if (b) dropped.championOnly += 1;
    else if (a) dropped.candidateOnly += 1;
    else dropped.both += 1;
    drops.push({ key: k, championCause: a ? null : causeOf(champion, k), candidateCause: b ? null : causeOf(candidate, k) });
  }
  if (paired === 0) return { promote: false, verdict: "insufficient", b: 0, c: 0, paired, dropped, drops };
  const verdict = newSolvesVerdict(championSolved, candidateSolved);
  return { promote: verdict.promote, verdict: verdict.verdict, b: verdict.b, c: verdict.c, paired, dropped, drops };
}

/**
 * The generation's dropped-row counts. droppedPairs: over candidate-against-incumbent comparisons only (a merge child's
 * comparisons with its parents are not), each row without a verdict counts once, with its own recorded value as the
 * cause, under the side of the trial that produced it: championOnly for the incumbent's trial, candidateOnly for a
 * candidate's trial (a merge child's included). Evaluation order decides nothing here. A candidate's row is compared
 * against the incumbent right after its own trial, as the candidate's row, and it is the same object when the candidate
 * is promoted and its rows become the incumbent's, so it is never counted again; only the generation's first
 * incumbent's rows are ever counted from the incumbent's side. So the comparison side a row is counted from is the side
 * of its own trial. A side's causes add up to its rows, and the two sides add up to droppedPairs.rows.
 * droppedPairComparisons: the dropped pairs summed over every comparison, a merge child against its two parents
 * included, with a pair that has no verdict on either side under both.
 */
function createDropTally() {
  const comparisons = { championOnly: 0, candidateOnly: 0, both: 0 };
  const out = emptyDroppedPairs();
  // A row is the object one trial produced; the same object is the incumbent's row after a promotion. (A missing row,
  // which the loop never has, counts each time it drops a pair.)
  const counted = new Set();
  const count = (rows, key, side, cause) => {
    const row = rows instanceof Map ? rows.get(key) : undefined;
    if (row && counted.has(row)) return;
    if (row) counted.add(row);
    out.rows += 1;
    out[side].rows += 1;
    out[side][cause] += 1;
  };
  return {
    add(verdict, againstIncumbent, incumbentRows, candidateRows) {
      for (const side of Object.keys(comparisons)) comparisons[side] += verdict.dropped[side];
      if (!againstIncumbent) return;
      for (const drop of verdict.drops) {
        if (drop.championCause) count(incumbentRows, drop.key, "championOnly", drop.championCause);
        if (drop.candidateCause) count(candidateRows, drop.key, "candidateOnly", drop.candidateCause);
      }
    },
    droppedPairs: () => ({ rows: out.rows, championOnly: { ...out.championOnly }, candidateOnly: { ...out.candidateOnly } }),
    comparisons: () => ({ ...comparisons }),
  };
}

export function blockRules(block) {
  return String(block ?? "").split("\n").map(pythonStrip).filter(Boolean);
}

const ruleText = (rule) => rule.replace(/^[-*\u2022]\s+/, "");

export function renderNumberedRules(block) {
  const rules = blockRules(block);
  return rules.length ? rules.map((rule, i) => (i + 1) + ". " + ruleText(rule)).join("\n") : "(the block is empty)";
}

function cleanRuleText(text) {
  let out = pythonStrip(text);
  const quoted = QUOTED.exec(out);
  if (quoted) out = pythonStrip(quoted[2]);
  return out;
}

/** ADD / REPLACE <n> / DELETE <n> lines; at most maxOps are kept and the rest are counted, never silently lost. */
export function parseEditOps(text, maxOps = G1_SETTINGS.maxEditsPerReply) {
  const out = { ops: [], ignoredLines: 0, extraOps: 0 };
  if (typeof text !== "string") return out;
  for (const raw of text.split("\n")) {
    const line = pythonStrip(raw);
    if (!line) continue;
    let op = null;
    let m = ADD_LINE.exec(line);
    if (m) {
      const rule = cleanRuleText(m[1]);
      if (rule) op = { op: "add", text: rule };
    } else if ((m = REPLACE_LINE.exec(line))) {
      const rule = cleanRuleText(m[2]);
      if (rule) op = { op: "replace", n: Number(m[1]), text: rule };
    } else if ((m = DELETE_LINE.exec(line))) {
      op = { op: "delete", n: Number(m[1]) };
    }
    if (!op) out.ignoredLines += 1;
    else if (out.ops.length < maxOps) out.ops.push(op);
    else out.extraOps += 1;
  }
  return out;
}

/**
 * Applies edits by the ORIGINAL rule numbers (the first edit of a rule wins; out-of-range numbers are ignored), then
 * appends new rules that are not already present, then normalizes and cuts. No applicable edit leaves the block as is.
 */
export function applyEditOps(block, ops) {
  const base = normalizeBlock(typeof block === "string" ? block : "").block;
  const rules = blockRules(base);
  const out = rules.slice();
  const touched = new Set();
  let applied = 0;
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!op || (op.op !== "replace" && op.op !== "delete")) continue;
    const i = Number(op.n) - 1;
    if (!Number.isInteger(i) || i < 0 || i >= rules.length || touched.has(i)) continue;
    if (op.op === "replace" && (typeof op.text !== "string" || !op.text)) continue;
    touched.add(i);
    out[i] = op.op === "delete" ? null : "- " + op.text;
    applied += 1;
  }
  const kept = out.filter((rule) => rule !== null);
  const present = new Set(kept.map((rule) => ruleText(rule).toLowerCase()));
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!op || op.op !== "add" || typeof op.text !== "string" || !op.text) continue;
    const lower = op.text.toLowerCase();
    if (present.has(lower)) continue;
    present.add(lower);
    kept.push("- " + op.text);
    applied += 1;
  }
  return applied ? normalizeBlock(kept.join("\n")) : normalizeBlock(base);
}

function truncateMiddle(text, maxCodePoints) {
  const chars = Array.from(text);
  if (chars.length <= maxCodePoints) return { text, droppedCodePoints: 0 };
  const head = Math.floor(maxCodePoints / 2);
  const tail = maxCodePoints - head;
  return {
    text: chars.slice(0, head).join("") + "\n[... part left out ...]\n" + chars.slice(chars.length - tail).join(""),
    droppedCodePoints: chars.length - maxCodePoints,
  };
}

/** A transcript as a prompt shows it: the marker line dropped, task-id positions removed, the middle cut if long. */
export function transcriptForPrompt(transcript, maxCodePoints = G1_SETTINGS.transcriptMaxCodePoints) {
  const lines = String(transcript ?? "").split("\n");
  if (lines.length && MARKER_LINE.test(lines[0])) lines.shift();
  return truncateMiddle(scrubChatText(lines.join("\n")), maxCodePoints);
}

function feedbackForPrompt(feedback, maxCodePoints) {
  return truncateMiddle(scrubChatText(feedback), maxCodePoints);
}

function shown(row, settings) {
  return "Conversation:\n" + transcriptForPrompt(row.transcript, settings.transcriptMaxCodePoints).text
    + "\nEvaluation:\n" + feedbackForPrompt(row.feedback, settings.feedbackMaxCodePoints).text;
}

/** The messages of one proposer, or null when it has nothing to show (then no chat is sent). */
export function buildProposerMessages(kind, { incumbent = "", rows, pairs = [], settings = G1_SETTINGS } = {}) {
  const s = { ...G1_SETTINGS, ...(settings || {}) };
  const table = rows instanceof Map ? rows : new Map();
  const ordered = pairs.map((pair) => ({ ...pair, row: table.get(pairKey(pair.taskId, pair.seed)) })).filter((entry) => entry.row);
  const fails = ordered.filter((entry) => entry.row.recorded === "fail");
  const passes = ordered.filter((entry) => entry.row.recorded === "pass");
  const current = "Current block, numbered rules:\n" + renderNumberedRules(incumbent);
  let user = null;
  if (kind === "failures") {
    if (!fails.length) return null;
    const examples = fails.slice(0, s.maxFailuresShown).map((entry, i) => "Example " + letter(i) + "\n" + shown(entry.row, s));
    user = [current, ...examples, "Propose your edits now."].join("\n\n");
  } else if (kind === "contrast") {
    if (!fails.length || !passes.length) return null;
    let chosen = null;
    for (const failed of fails) {
      const passed = passes.find((entry) => entry.taskId === failed.taskId);
      if (passed) { chosen = [passed, failed]; break; }
    }
    const [passed, failed] = chosen || [passes[0], fails[0]];
    user = [current, "Passed conversation.\n" + shown(passed.row, s), "Failed conversation.\n" + shown(failed.row, s), "Propose your edits now."].join("\n\n");
  } else {
    return null;
  }
  return [{ role: "system", content: SYSTEM_PROMPTS[kind] }, { role: "user", content: scrubChatText(user) }];
}

export function buildMergeMessages(blockA, blockB, settings = G1_SETTINGS) {
  void settings;
  const b = blockRules(blockB).map((rule) => "- " + ruleText(rule)).join("\n") || "(the block is empty)";
  const user = ["Version A, numbered rules:\n" + renderNumberedRules(blockA), "Version B:\n" + b, "Propose your edits to version A now."].join("\n\n");
  return [{ role: "system", content: SYSTEM_PROMPTS.merge }, { role: "user", content: scrubChatText(user) }];
}

const verdictFields = (v) => ({ promote: v.promote, verdict: v.verdict, b: v.b, c: v.c, paired: v.paired, dropped: { ...v.dropped } });

function rank(survivors) {
  return survivors.slice().sort((x, y) => y.verdict.b - x.verdict.b || codePointLength(x.block) - codePointLength(y.block) || x.order - y.order);
}

function haltOf(reply, port) {
  if (reply && reply.ok === false) return reply.error === "cap" ? "cap" : "refused";
  if (!reply || reply.ok !== true) throw new Error(port + " port returned an unknown reply shape");
  return null;
}

/**
 * One generation. trial(taskId, seed, block) and chat(messages, maxTokens) are the handle's two calls, one at a time.
 * Stops on a cap error (what it keeps is settings.onCapMidRound's choice), on a refusal (the incumbent stands, never a
 * half-run candidate), when the incumbent has no failed pair left on the minibatch (nothing can promote), at the
 * round bound, or on an error: a thrown error, or a trial result whose recorded value is outside the six (reason
 * RECORDED_VALUE_REASON). The stop line carries an error's reason when it has one. When a cap ended the generation,
 * the result and the stop line carry capRound {round, proposed, fullyMeasured, kept}; otherwise neither has the key.
 */
export async function runGeneration({ generation = 1, taskIds = [], incumbent = "", trial, chat, settings = G1_SETTINGS, log = () => {} } = {}) {
  const s = { ...G1_SETTINGS, ...(settings || {}) };
  const state = { incumbent: normalizeBlock(typeof incumbent === "string" ? incumbent : "").block, rounds: 0, promotions: 0, candidatesTried: 0 };
  // Blocks not measured because they were measured or queued already in this generation, by what they repeat.
  const repeats = { incumbent: 0, sameRound: 0, earlierRound: 0 };
  const drops = createDropTally();
  const lineage = [];
  const emit = (event) => { lineage.push(event); log(event); };
  // capRound is given only when a cap ended the generation; without one, the result and the stop line have no such key.
  const done = (stop, error = null, capRound = null) => {
    const reason = error && typeof error.reason === "string" ? { reason: error.reason } : {};
    const capField = capRound ? { capRound } : {};
    log({ event: "stop", stop, rounds: state.rounds, promotions: state.promotions, ...(capRound ? { capRound: { ...capRound } } : {}), ...reason, ...(error ? { message: String((error && error.message) || error) } : {}) });
    return {
      incumbent: state.incumbent,
      stop,
      error,
      rounds: state.rounds,
      promotions: state.promotions,
      candidatesTried: state.candidatesTried,
      ...capField,
      repeatsSkipped: repeats.incumbent + repeats.sameRound + repeats.earlierRound,
      repeatsSkippedByKind: { ...repeats },
      droppedPairs: drops.droppedPairs(),
      droppedPairComparisons: drops.comparisons(),
      lineage,
    };
  };
  // The candidates of the current round that were fully measured and passed the rule against the round's incumbent (a
  // merge child only when kept), in the order measured. Reset when a round begins.
  let survivors = [];
  // What the current round has done, for the record of a cap: proposed counts the blocks it produced to measure (a
  // proposal that became a candidate, and a merge child once made; a skipped repeat is not one), fullyMeasured those
  // whose measurement completed. Reset when a round begins, with survivors; both stay 0 while the first incumbent is
  // being measured (round 0).
  let roundCounts = { proposed: 0, fullyMeasured: 0 };
  // A halt ends the generation. Only a cap under keep-passed-candidate keeps a candidate: the first of the round's
  // survivors by rank(), the ranking and tie-break the round itself promotes with. A refusal never keeps one. A cap
  // writes capRound: the round, its two counts, and what was kept, a candidate (chosen among the fully measured ones
  // only) or the incumbent.
  const stopOn = (halt) => {
    let kept = "incumbent";
    if (halt === "cap" && s.onCapMidRound === "keep-passed-candidate" && survivors.length) {
      const [best] = rank(survivors);
      state.incumbent = best.block;
      state.promotions += 1;
      kept = "candidate";
      emit({ event: "promoted", round: best.round, kind: best.kind, b: best.verdict.b, codePoints: codePointLength(best.block), blockSha256: sha256hex(best.block), onCap: "keep-passed-candidate" });
    }
    const capRound = halt === "cap" ? { round: state.rounds, proposed: roundCounts.proposed, fullyMeasured: roundCounts.fullyMeasured, kept } : null;
    return done(halt, null, capRound);
  };
  try {
    if (!ON_CAP_MID_ROUND.includes(s.onCapMidRound)) throw new Error("onCapMidRound must be keep-incumbent or keep-passed-candidate");
    const { pairs, dropped } = chooseMinibatch({ generation, taskIds, tasksPerBatch: s.tasksPerBatch, seedsPerTask: s.seedsPerTask });
    emit({ event: "minibatch", pairs: pairs.length, droppedTasks: dropped.tasks, droppedSeedsPerTask: dropped.seedsPerTask });
    const evaluate = async (block) => {
      const rows = new Map();
      for (const { taskId, seed } of pairs) {
        const reply = await trial(taskId, seed, block);
        const halt = haltOf(reply, "trial");
        if (halt) return { rows, halt };
        const result = reply.result && typeof reply.result === "object" ? reply.result : {};
        const recorded = recordedValueOf(result);
        if (recorded === null) throw recordedValueError(result);
        rows.set(pairKey(taskId, seed), {
          recorded,
          transcript: typeof result.transcript === "string" ? result.transcript : "",
          feedback: typeof result.feedback === "string" ? result.feedback : "",
        });
      }
      return { rows, halt: null };
    };
    const counts = (rows) => {
      const c = { pass: 0, fail: 0, noData: 0 };
      for (const row of rows.values()) c[row.recorded === "pass" ? "pass" : row.recorded === "fail" ? "fail" : "noData"] += 1;
      return c;
    };
    // sha256 of every block measured or queued for measurement in this generation.
    const tried = new Set([sha256hex(state.incumbent)]);

    const first = await evaluate(state.incumbent);
    if (first.halt) return stopOn(first.halt);
    let incumbentRows = first.rows;
    emit({ event: "incumbent", ...counts(incumbentRows), codePoints: codePointLength(state.incumbent) });

    for (let round = 1; round <= s.roundBound; round += 1) {
      if (s.stopWhenIncumbentHasNoFailedPair && ![...incumbentRows.values()].some((row) => row.recorded === "fail")) return done("nothing-to-gain");
      state.rounds = round;
      survivors = [];
      roundCounts = { proposed: 0, fullyMeasured: 0 };
      const candidates = [];
      for (const kind of ["failures", "contrast"].slice(0, Math.max(0, s.proposers))) {
        const messages = buildProposerMessages(kind, { incumbent: state.incumbent, rows: incumbentRows, pairs, settings: s });
        if (!messages) { emit({ event: "proposal", round, kind, status: "nothing-to-show" }); continue; }
        const reply = await chat(messages, s.proposerMaxTokens);
        const halt = haltOf(reply, "chat");
        if (halt) return stopOn(halt);
        if (reply.status !== 200 || typeof reply.text !== "string") { emit({ event: "proposal", round, kind, status: "no-reply" }); continue; }
        const parsed = parseEditOps(reply.text, s.maxEditsPerReply);
        const block = applyEditOps(state.incumbent, parsed.ops).block;
        // no-change (the incumbent), duplicate (a candidate of this round) and repeat (a block of an earlier round) are
        // blocks already measured or queued in this generation: skipped, counted by kind.
        const status = !parsed.ops.length ? "no-edit"
          : block === state.incumbent ? "no-change"
            : candidates.some((c) => c.block === block) ? "duplicate"
              : tried.has(sha256hex(block)) ? "repeat" : "candidate";
        if (status === "no-change") repeats.incumbent += 1;
        else if (status === "duplicate") repeats.sameRound += 1;
        else if (status === "repeat") repeats.earlierRound += 1;
        emit({ event: "proposal", round, kind, status, ops: parsed.ops.length, ignoredLines: parsed.ignoredLines, extraOps: parsed.extraOps });
        if (status === "candidate") {
          tried.add(sha256hex(block));
          candidates.push({ kind, block, order: candidates.length });
          roundCounts.proposed += 1;
        }
      }

      for (const candidate of candidates) {
        state.candidatesTried += 1;
        const measured = await evaluate(candidate.block);
        if (measured.halt) return stopOn(measured.halt);
        roundCounts.fullyMeasured += 1;
        const v = pairedVerdict(incumbentRows, measured.rows);
        drops.add(v, true, incumbentRows, measured.rows);
        emit({ event: "verdict", round, kind: candidate.kind, ...verdictFields(v), codePoints: codePointLength(candidate.block) });
        if (v.promote) survivors.push({ ...candidate, round, rows: measured.rows, verdict: v });
      }

      if (survivors.length >= 2) {
        const [a, b] = rank(survivors);
        const reply = await chat(buildMergeMessages(a.block, b.block, s), s.mergeMaxTokens);
        const halt = haltOf(reply, "chat");
        if (halt) return stopOn(halt);
        let child = null;
        let status = "no-child";
        if (reply.status === 200 && typeof reply.text === "string") {
          const parsed = parseEditOps(reply.text, s.mergeMaxEdits);
          if (parsed.ops.length) {
            const merged = applyEditOps(a.block, parsed.ops).block;
            if (tried.has(sha256hex(merged))) {
              // A child counts once, under the first kind that fits: the incumbent, a block of this round, an earlier one.
              status = "repeat";
              if (merged === state.incumbent) repeats.incumbent += 1;
              else if (candidates.some((c) => c.block === merged)) repeats.sameRound += 1;
              else repeats.earlierRound += 1;
            } else {
              child = merged;
            }
          }
        }
        if (child === null) {
          emit({ event: "merge", round, kept: false, status });
        } else {
          tried.add(sha256hex(child));
          state.candidatesTried += 1;
          roundCounts.proposed += 1;
          const measured = await evaluate(child);
          if (measured.halt) return stopOn(measured.halt);
          roundCounts.fullyMeasured += 1;
          const versusA = pairedVerdict(a.rows, measured.rows);
          const versusB = pairedVerdict(b.rows, measured.rows);
          const versusIncumbent = pairedVerdict(incumbentRows, measured.rows);
          drops.add(versusA, false);
          drops.add(versusB, false);
          drops.add(versusIncumbent, true, incumbentRows, measured.rows);
          const kept = versusA.promote && versusB.promote && versusIncumbent.promote;
          emit({ event: "merge", round, kept, status: "tried", versusParentA: verdictFields(versusA), versusParentB: verdictFields(versusB), versusIncumbent: verdictFields(versusIncumbent), codePoints: codePointLength(child) });
          // Only a kept child is a candidate that passed the arm's rule; a discarded child never ships.
          if (kept) survivors.push({ kind: "merge", block: child, round, rows: measured.rows, verdict: versusIncumbent, order: candidates.length });
        }
      }

      if (survivors.length) {
        const [winner] = rank(survivors);
        state.incumbent = winner.block;
        incumbentRows = winner.rows;
        state.promotions += 1;
        emit({ event: "promoted", round, kind: winner.kind, b: winner.verdict.b, codePoints: codePointLength(winner.block), blockSha256: sha256hex(winner.block) });
      }
    }
    return done("round-bound");
  } catch (error) {
    return done("error", error);
  }
}

export function runG1GenerationLoopSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => { if (condition) pass += 1; else { fail += 1; console.error("[g1-generation-loop] FAIL " + name); } };
  const ids = ["dev-greenhouse-rota", "dev-bell-tower-trap", "dev-lighthouse-log-tokens", "dev-hive-inspection-long", "dev-orchard-marker", "dev-ferry-crossing-infra"];
  const one = chooseMinibatch({ generation: 1, taskIds: ids });
  ok("minibatch is deterministic", JSON.stringify(one) === JSON.stringify(chooseMinibatch({ generation: 1, taskIds: ids.slice().reverse() })));
  ok("minibatch matches the documented rule", one.pairs.map((p) => p.taskId.slice(4, 8) + p.seed).join(",") === "bell7,bell8,gree5,gree7,hive5,hive6,ferr6,ferr7");
  ok("minibatch rotates", JSON.stringify(chooseMinibatch({ generation: 2, taskIds: ids }).pairs) !== JSON.stringify(one.pairs));
  ok("minibatch reports what it left out", one.dropped.tasks === 2 && one.dropped.seedsPerTask === 2);
  const parsed = parseEditOps("ADD: a\nREPLACE 1: b\nDELETE 2\nADD: c\nnoise", 3);
  ok("edit ops capped and counted", parsed.ops.length === 3 && parsed.extraOps === 1 && parsed.ignoredLines === 1);
  ok("edits apply by original numbers", applyEditOps("- x\n- y", [{ op: "replace", n: 1, text: "X" }, { op: "delete", n: 2 }, { op: "add", text: "z" }]).block === "- X\n- z");
  ok("no applicable edit leaves the block", applyEditOps("- x", [{ op: "delete", n: 4 }]).block === "- x");
  ok("added rules are normalized", applyEditOps("", [{ op: "add", text: "a task_id=q; b" }]).block === "- a  b");
  ok("prompts carry the block-rule sentence", Object.values(SYSTEM_PROMPTS).every((p) => p.includes(BLOCK_RULE_SENTENCE)));
  ok("prompt kinds are recognised", promptKindOf(buildMergeMessages("- a", "- b")) === "merge" && promptKindOf([{ role: "system", content: "x" }]) === null);
  ok("marker line dropped", transcriptForPrompt("task_id=x;\nuser: hi", 100).text === "user: hi");
  ok("empty evidence is insufficient", pairedVerdict(new Map(), new Map()).verdict === "insufficient");
  ok("pair keys keep task and seed apart", pairKey("a", 5) !== pairKey("a5", 5) && pairKey("a", 5) !== pairKey("a", 6));
  ok("settings are frozen", Object.isFrozen(G1_SETTINGS) && G1_SETTINGS.roundBound === 8);
  ok("keep-incumbent is the default", G1_SETTINGS.onCapMidRound === "keep-incumbent" && ON_CAP_MID_ROUND.includes(G1_SETTINGS.onCapMidRound));
  ok("printed settings carry the seeds and the chosen value", JSON.stringify(printedSettings("keep-passed-candidate").seeds) === "[5,6,7,8]" && printedSettings("keep-passed-candidate").onCapMidRound === "keep-passed-candidate");
  ok("a recorded value outside the six is none of them", recordedValueOf({ recorded: "skipped" }) === null && recordedValueOf({}) === null && recordedValueOf({ recorded: "cap_arm" }) === "cap_arm");
  ok("a recorded value outside the six stops with a named reason", recordedValueError({ recorded: "skipped" }).reason === RECORDED_VALUE_REASON && !recordedValueError({ recorded: "skipped" }).message.includes("skipped"));
  ok("a dropped pair keeps its cause on each side", JSON.stringify(pairedVerdict(new Map([["k", { recorded: "infra" }]]), new Map([["k", { recorded: "timeout_arm" }]])).drops) === JSON.stringify([{ key: "k", championCause: "infra", candidateCause: "timeout_arm" }]));
  console.log("[g1-generation-loop-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runG1GenerationLoopSelftest() ? 0 : 1;
}
