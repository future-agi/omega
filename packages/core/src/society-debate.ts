/**
 * Debate for `runSociety({ assignmentPolicy: "debate" })`.
 *
 * One subtask goes to several members. In the first round each member answers on its own; in every
 * later round each member sees the other members' previous answers and its own, and gives a revised
 * answer. The subtask's artifact is then picked from the final round's answers:
 *
 * 1. The answers are grouped into clusters of equivalent answers. With a `clusterModel` (the runtime
 *    passes its `workerProvider` when no `debateJudge` is set), that model is asked once to group
 *    them; otherwise, or when its reply holds no clusters, answers with the same normalized final
 *    answer ({@link normalizedSocietyDebateAnswer}) are one cluster.
 * 2. A host judge, when set and it names a debater, picks the kept answer (`decidedBy: "judge"`).
 * 3. Otherwise each member votes for its own cluster. A cluster with more than half the votes wins
 *    (`decidedBy: "vote"`). When none has a majority the owner's answer is kept
 *    (`decidedBy: "owner-fallback"`) and the record carries a `dissent` naming the other members.
 *
 * The only model call here is the cluster request. The runtime hands this module `execute`, which runs
 * one member once, and `majority`, which is `consensus(votes, "majority")` from society-runtime. It is
 * passed in so this module has no value dependency on the runtime (the module-cycles guard).
 */

import type { ConsensusVote } from "./society-runtime.js";
import type { Message, ModelProvider, ModelResponse } from "./types.js";

/** Decides whether the approving weight of `votes` is a majority. */
export type SocietyDebateMajority = (votes: readonly ConsensusVote[]) => boolean;

/** Members a debate fans a subtask out to when `debateFanOut` is unset (capped at the society's size). */
export const DEFAULT_SOCIETY_DEBATE_FAN_OUT = 3;
/** Rounds a debate runs when `debateRounds` is unset: the opening answers and one critique round. */
export const DEFAULT_SOCIETY_DEBATE_ROUNDS = 2;
/** Characters of each other member's answer shown in a critique round's text input. */
const DEBATE_ANSWER_CLIP = 2_000;
/** The `error` of an answer that was empty or only whitespace. */
const EMPTY_ANSWER = "empty answer";

/** One member's answer in one debate round. */
export interface SocietyDebateAnswer {
  /** The member. */
  readonly memberId: string;
  /** Its answer. Empty when the member failed this round. */
  readonly answer: string;
  /**
   * Why the member failed this round, when it did: its call threw, or it answered with nothing but
   * whitespace (`"empty answer"`). A failed answer gets no vote and is not shown to others.
   */
  readonly error?: string;
}

/** One round of a debate. */
export interface SocietyDebateRound {
  /** 1 for the opening answers, then 2, 3, … for the critique-and-revise rounds. */
  readonly round: number;
  /** Each debater's answer, in debater order. */
  readonly answers: readonly SocietyDebateAnswer[];
}

/**
 * What a debating member receives in `SocietyWorkerExecutorContext.debate`. The same answers also reach
 * its text input as a `DEBATE ROUND <n> OF <rounds>` block.
 */
export interface SocietyDebateContext {
  /** This round: 1 is the opening answer, later rounds are critique and revise. */
  readonly round: number;
  /** How many rounds the debate runs. */
  readonly rounds: number;
  /** The debating members, the subtask's owner first. */
  readonly debaters: readonly string[];
  /** The other members' answers from the previous round. Empty in round 1. Failed answers are left out. */
  readonly peerAnswers: readonly SocietyDebateAnswer[];
  /** This member's own answer from the previous round, when it gave one. */
  readonly previousAnswer?: string;
}

/** What `SocietyRuntimeOptions.debateJudge` receives. */
export interface SocietyDebateJudgeInput {
  /** The society. */
  readonly societyId: string;
  /** The debated subtask. */
  readonly subtaskId: string;
  /** Its objective. */
  readonly objective: string;
  /** The member that owns the subtask. */
  readonly owner: string;
  /** The final round's successful answers, in debater order. */
  readonly answers: readonly SocietyDebateAnswer[];
  /** Every round, for a judge that wants the whole exchange. */
  readonly rounds: readonly SocietyDebateRound[];
  /**
   * The subtask's abort signal: it aborts when the run is aborted or the subtask passes its
   * `termination.perSubtaskMs`. Pass it to a model call the judge makes.
   */
  readonly signal?: AbortSignal;
}

/** Picks a debate's winner: returns the `memberId` of the answer to keep. */
export type SocietyDebateJudge = (input: SocietyDebateJudgeInput) => string | Promise<string>;

/** The answer a debate kept. */
export interface SocietyDebateWinner {
  /** The member whose answer was kept. */
  readonly memberId: string;
  /** The kept answer: the subtask's artifact. */
  readonly answer: string;
  /** How many final-round answers are in its cluster (its own included). */
  readonly votes: number;
  /** Whether those votes are more than half the final round's votes, by `consensus(votes, "majority")`. */
  readonly majority: boolean;
}

/**
 * The disagreement a debate decided without a majority, in `SocietyDebateRecord.dissent`. It is
 * recorded whether or not `SocietyRuntimeOptions.dissent` is on; with it on, each dissenter is also
 * raised on the dissent register.
 */
export interface SocietyDebateDissent {
  /** The members whose final answers are not in the kept answer's cluster, in debater order. */
  readonly dissenters: readonly string[];
  /** Why the decision is a fallback, with the largest cluster's size. */
  readonly reason: string;
}

/** One debated subtask, in `SocietyRunResult.debates`. */
export interface SocietyDebateRecord {
  /** The debated subtask. */
  readonly subtaskId: string;
  /** The member that owns it; its run is the one `subtaskExecution` lists. */
  readonly owner: string;
  /** The debating members, the owner first. */
  readonly debaters: readonly string[];
  /** Every round, in order. */
  readonly rounds: readonly SocietyDebateRound[];
  /** The kept answer. */
  readonly winner: SocietyDebateWinner;
  /**
   * `judge` when `debateJudge` named a debater; `vote` when a cluster of equivalent answers had a
   * majority; `owner-fallback` when none had: the owner's answer was kept, or, when the owner gave no
   * final answer, the largest cluster's (a tie goes to the cluster listed first).
   */
  readonly decidedBy: "vote" | "judge" | "owner-fallback";
  /**
   * The final round's answering members grouped into clusters of equivalent answers, each in debater
   * order, the clusters in order of their first member.
   */
  readonly clusters: readonly (readonly string[])[];
  /** `model` when the cluster model grouped the answers, `normalized` when normalized final answers did. */
  readonly clusteredBy: "model" | "normalized";
  /** Present exactly when `decidedBy` is `owner-fallback`. */
  readonly dissent?: SocietyDebateDissent;
  /**
   * Why the judge's pick or the cluster model's grouping was not used (it threw, named no member with a
   * final answer, or replied with no clusters), when it was not.
   */
  readonly judgeError?: string;
}

/** Input to {@link runSocietyDebate}. */
export interface RunSocietyDebateInput {
  readonly societyId: string;
  readonly subtaskId: string;
  readonly objective: string;
  /** The debaters, the owner first. */
  readonly debaters: readonly string[];
  /** Total rounds, at least 1. */
  readonly rounds: number;
  /** The majority rule: `(votes) => consensus(votes, "majority")`. */
  readonly majority: SocietyDebateMajority;
  /** Runs one member once. Throwing records a failed answer for that member in that round. */
  readonly execute: (memberId: string, debate: SocietyDebateContext) => Promise<string>;
  readonly judge?: SocietyDebateJudge;
  /**
   * The model asked to group equivalent final answers (one call per debate, with `signal`). Without it,
   * normalized final answers are grouped. `runSociety` passes its `workerProvider` when no `debateJudge`
   * is set.
   */
  readonly clusterModel?: ModelProvider;
  /** When aborted, the debate stops and rethrows instead of recording failed answers. */
  readonly signal?: AbortSignal;
}

/**
 * The debaters for one subtask: the owner, then the other members in society order, up to `fanOut`.
 *
 * @param owner - The member that owns the subtask.
 * @param memberIds - The society's members, in order.
 * @param fanOut - How many members debate, the owner included.
 * @returns At most `fanOut` member ids, the owner first.
 */
export function selectSocietyDebaters(owner: string, memberIds: readonly string[], fanOut: number): string[] {
  const others = memberIds.filter((id) => id !== owner);
  // NaN would make slice(0, NaN) empty and drop the owner; treat it as "owner only".
  const width = Number.isNaN(fanOut) ? 1 : Math.max(1, Math.floor(fanOut));
  return [owner, ...others].slice(0, width);
}

/**
 * The text block a debating member's input carries in each round.
 *
 * @param debate - The member's debate context.
 * @returns `DEBATE ROUND <n> OF <rounds>` and, after round 1, the previous answers (each clipped to
 * 2,000 characters) and the instruction to critique and revise.
 */
export function renderSocietyDebateBlock(debate: SocietyDebateContext): string {
  if (debate.round === 1) {
    return `DEBATE ROUND 1 OF ${debate.rounds}: answer on your own. ${debate.debaters.length - 1} other member(s) answer the same subtask; later rounds compare the answers.`;
  }
  const clip = (text: string): string => text.length > DEBATE_ANSWER_CLIP ? `${textStart(text, DEBATE_ANSWER_CLIP)}…` : text;
  return [
    `DEBATE ROUND ${debate.round} OF ${debate.rounds}: the other members' answers from round ${debate.round - 1} follow.`,
    ...(debate.previousAnswer !== undefined ? [`Your previous answer:\n${clip(debate.previousAnswer)}`] : []),
    ...debate.peerAnswers.map((peer) => `Answer from ${peer.memberId}:\n${clip(peer.answer)}`),
    "Critique these answers and your own, then give your revised answer to the subtask. Reply with the answer only.",
  ].join("\n\n");
}

/** Case and runs of whitespace folded: the last resort of {@link normalizedSocietyDebateAnswer}. */
function foldedText(answer: string): string {
  return answer.trim().replace(/\s+/g, " ").toLowerCase();
}

const ANSWER_LABEL = /^(?:final\s+answer|answer)\s*[:\-]\s*/iu;
const QUOTED_SPAN = /"([^"]+)"|\u201c([^\u201d]+)\u201d|`([^`]+)`/gu;
// One token: (1) a number standing on its own, not glued to a letter, digit or identifier character on either
// side (`r2`, `v1.2`), whose commas group thousands only (`1,024`), with its minus sign (- or U+2212); (2) a word,
// letters with their combining marks; (3) a sign that changes what a number means (%, $, euro, pound, yen, degree).
const TOKEN = /((?<![\p{L}\p{M}\p{N}_.\-\u2212])[-\u2212]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\p{L}\p{M}\p{N}_]))|([\p{L}\p{M}\p{N}]+)|([%$\u20ac\u00a3\u00a5\u00b0])/gu;
const ARTICLES = new Set(["a", "an", "the"]);
/** Words that only frame a number ("So the total is 42."): with nothing else beside it, the numbers are the answer. */
const NUMBER_FILLER = new Set(["answer", "final", "is", "so", "thus", "therefore", "total", "result", "equals", "equal", "to", "it", "of", "sum"]);

/** A number in its shortest form: commas dropped, no leading zeros, no trailing fraction zeros (`3.50` is `3.5`). */
function shortestNumber(raw: string): string {
  const negative = /^[-\u2212]/u.test(raw);
  const [whole = "", fraction = ""] = raw.replace(/^[-\u2212]/u, "").replace(/,/gu, "").split(".");
  const integer = whole.replace(/^0+(?=\d)/u, "");
  const decimals = fraction.replace(/0+$/u, "");
  const body = decimals.length > 0 ? `${integer}.${decimals}` : integer;
  return negative && /[1-9]/u.test(body) ? `-${body}` : body;
}

/**
 * The normalized final answer a debate votes on when no model groups the answers.
 *
 * 1. The last non-empty line, without a leading `Final answer:` or `Answer:` label.
 * 2. Its last quoted span (`"..."`, curly double quotes or backticks), when it has one.
 * 3. That text, composed (Unicode NFC) and lowercased, as tokens: the numbers that stand on their own (not part
 *    of a word such as `r2` or `v1.2`), each in its shortest form (`1,024` is `1024`, `3.50` is `3.5`, and a
 *    minus sign written as U+2212 is `-`); the words, with their combining marks and without the articles a, an
 *    and the; and the signs %, $, euro, pound, yen and degree. Other punctuation is dropped.
 * 4. When the only other tokens are words that frame a number (answer, final, is, so, thus, therefore,
 *    total, result, equals, equal, to, it, of, sum), the numbers alone: `So the total is 42.` and `42`
 *    match. Otherwise every token, numbers included: `Step 1: Sydney` and `Step 1: Canberra` do not.
 *
 * When that leaves nothing, the whole answer with case and whitespace folded.
 *
 * @param answer - One member's final answer.
 * @returns The key answers are grouped by.
 */
export function normalizedSocietyDebateAnswer(answer: string): string {
  const lines = answer.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  const line = (lines.at(-1) ?? "").replace(ANSWER_LABEL, ""), lastClose = line.lastIndexOf("\u201d") + 1; // a curly quote opened after it opens no span
  const quoted = [...(line.slice(0, lastClose) + line.slice(lastClose).replace(/\u201c/gu, " ")).matchAll(QUOTED_SPAN)].map((match) => line.slice(match.index + 1, match.index + match[0].length - 1)).filter((span) => span.trim().length > 0);
  const target = quoted.at(-1) ?? line;
  const tokens = [...target.normalize("NFC").toLowerCase().matchAll(TOKEN)]
    .map((match) => (match[1] !== undefined ? { number: true, text: shortestNumber(match[1]) } : { number: false, text: match[2] ?? match[3] ?? "" }))
    .filter((token) => token.number || !ARTICLES.has(token.text));
  const numbers = tokens.filter((token) => token.number).map((token) => token.text);
  if (numbers.length > 0 && tokens.every((token) => token.number || NUMBER_FILLER.has(token.text))) return numbers.join(" ");
  const words = tokens.map((token) => token.text).join(" ");
  return words.length > 0 ? words : foldedText(answer);
}

/** Groups answers with the same normalized final answer, in order of each cluster's first member. */
function normalizedClusters(answers: readonly SocietyDebateAnswer[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const answer of answers) {
    const key = normalizedSocietyDebateAnswer(answer.answer);
    groups.set(key, [...(groups.get(key) ?? []), answer.memberId]);
  }
  return [...groups.values()];
}

/**
 * Picks the answer the most members give, one vote each, grouping answers by their normalized final
 * answer ({@link normalizedSocietyDebateAnswer}). A tie goes to the group holding the owner (the first
 * debater), then to the group whose first member comes first.
 *
 * @param answers - The final round's successful answers, in debater order (the owner first when it answered).
 * @param owner - The subtask's owner.
 * @param majority - The majority rule over the votes.
 * @returns The winner, or `undefined` when there are no answers.
 */
export function tallySocietyDebate(
  answers: readonly SocietyDebateAnswer[],
  owner: string,
  majority: SocietyDebateMajority
): SocietyDebateWinner | undefined {
  return tallyClusters(answers, normalizedClusters(answers), owner, majority)?.winner;
}

/** The largest cluster (ties: the owner's, then the first listed) and its winner. */
function tallyClusters(
  answers: readonly SocietyDebateAnswer[],
  clusters: readonly (readonly string[])[],
  owner: string,
  majority: SocietyDebateMajority
): { readonly cluster: readonly string[]; readonly winner: SocietyDebateWinner } | undefined {
  if (answers.length === 0 || clusters.length === 0) return undefined;
  let best: readonly string[] | undefined;
  for (const cluster of clusters) {
    if (best === undefined) { best = cluster; continue; }
    const delta = cluster.length - best.length;
    if (delta > 0 || (delta === 0 && cluster.includes(owner) && !best.includes(owner))) best = cluster;
  }
  const chosen = best!;
  const keptId = chosen.includes(owner) ? owner : chosen[0]!;
  const kept = answers.find((answer) => answer.memberId === keptId)!;
  return { cluster: chosen, winner: { memberId: kept.memberId, answer: kept.answer, votes: chosen.length, majority: majority(clusterVotes(answers, chosen)) } };
}

/** One vote per answering member: approving when it is in `cluster`. */
function clusterVotes(answers: readonly SocietyDebateAnswer[], cluster: readonly string[]): ConsensusVote[] {
  return answers.map((answer) => ({ agentId: answer.memberId, approve: cluster.includes(answer.memberId) }));
}

/** Characters of each answer the cluster model is shown. */
const CLUSTER_ANSWER_CLIP = 2_000;

/**
 * Asks `model` to group the final answers into clusters of equivalent answers. Every answering member
 * ends up in exactly one cluster: an id the reply repeats keeps its first cluster, an unknown id is
 * dropped, and a member the reply leaves out becomes a cluster of its own.
 *
 * @throws Error - When the reply holds no clusters (no JSON object with a `clusters` array of id arrays
 * naming at least one answering member), or the call fails.
 */
async function modelClusters(
  model: ModelProvider,
  objective: string,
  answers: readonly SocietyDebateAnswer[],
  signal: AbortSignal | undefined
): Promise<string[][]> {
  const clip = (text: string): string => text.length > CLUSTER_ANSWER_CLIP ? `${textStart(text, CLUSTER_ANSWER_CLIP)}…` : text;
  const prompt = [
    "DEBATE JUDGE: group the members' final answers into clusters of equivalent answers.",
    `QUESTION: ${objective}`,
    "ANSWERS:",
    ...answers.map((answer) => `- id=${answer.memberId}: ${clip(answer.answer)}`),
    "",
    "Two answers are equivalent when they give the same final answer, even in different words. Put every id in exactly one cluster.",
    'Respond ONLY with JSON: {"clusters":[["<id>","<id>"],["<id>"]]}'
  ].join("\n");
  const response = await generateViaStream(model, {
    agent: { id: "society-debate-judge", name: "society-debate-judge", instructions: "Group equivalent answers.", model: model.id },
    messages: [{ role: "user", content: prompt }] as Message[],
    tools: [],
    modalities: ["text"],
    ...(signal !== undefined ? { signal } : {})
  }, { stream: spendBudgetLedgerForProvider(model) === undefined });
  const reply = responseText(response);
  const parsed = parseClusters(reply);
  const ids = answers.map((answer) => answer.memberId);
  const seen = new Set<string>();
  const clusters: string[][] = [];
  for (const group of parsed ?? []) {
    const members = ids.filter((id) => group.includes(id) && !seen.has(id));
    members.forEach((id) => seen.add(id));
    if (members.length > 0) clusters.push(members);
  }
  if (clusters.length === 0) {
    throw new Error(`the debate judge model's reply held no clusters: ${JSON.stringify(reply.slice(0, 200))}`);
  }
  for (const id of ids) if (!seen.has(id)) clusters.push([id]);
  return clusters.sort((left, right) => ids.indexOf(left[0]!) - ids.indexOf(right[0]!));
}

function responseText(response: ModelResponse): string {
  const content = response.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "object" && part !== null && "text" in part ? String((part as { text: unknown }).text) : "")).join("");
  }
  return "";
}

/** The `clusters` array of the first JSON object in `reply` that has one, as id arrays; else undefined. */
function parseClusters(reply: string): string[][] | undefined {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value = JSON.parse(reply.slice(start, end + 1)) as { clusters?: unknown };
    if (!Array.isArray(value.clusters)) return undefined;
    return value.clusters
      .filter((group): group is unknown[] => Array.isArray(group))
      .map((group) => group.filter((id): id is string => typeof id === "string"));
  } catch {
    return undefined;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs one debate: `rounds` rounds of every debater, then the clustering, and the judge, the vote or the
 * owner fallback (see the module comment).
 *
 * @param input - The debaters, rounds, the member runner, the optional judge and the optional cluster model.
 * @returns The debate record; `winner.answer` is the subtask's artifact.
 * @throws Error - When no debater gave a non-empty answer in the final round; the message is the owner's
 * failure (`"empty answer"` for a blank one), or the first debater's when the owner has none.
 * @throws The abort reason - When `signal` aborts.
 */
export async function runSocietyDebate(input: RunSocietyDebateInput): Promise<SocietyDebateRecord> {
  const owner = input.debaters[0]!; const paced = input.parallel === true || input.stopOnConsensus === true;
  const rounds: SocietyDebateRound[] = paced ? await runPacedSocietyDebateRounds(input) : [];
  for (let round = 1; !paced && round <= input.rounds; round++) {
    const previous = rounds.at(-1)?.answers ?? [];
    const answers: SocietyDebateAnswer[] = [];
    for (const memberId of input.debaters) {
      const ownPrevious = previous.find((answer) => answer.memberId === memberId && answer.error === undefined);
      const debate: SocietyDebateContext = {
        round,
        rounds: input.rounds,
        debaters: [...input.debaters],
        peerAnswers: previous.filter((answer) => answer.memberId !== memberId && answer.error === undefined),
        ...(ownPrevious !== undefined ? { previousAnswer: ownPrevious.answer } : {}),
      };
      try {
        const answer = await input.execute(memberId, debate);
        // An empty answer is a failed one: it gets no vote and is not shown to the others.
        answers.push(answer.trim().length > 0 ? { memberId, answer } : { memberId, answer: "", error: EMPTY_ANSWER });
      } catch (error) {
        if (input.signal?.aborted === true) throw error;
        answers.push({ memberId, answer: "", error: errorText(error) });
      }
    }
    rounds.push({ round, answers });
  }
  const finalAnswers = (rounds.at(-1)?.answers ?? []).filter((answer) => answer.error === undefined);
  const base = { subtaskId: input.subtaskId, owner, debaters: [...input.debaters], rounds, ...(paced && rounds.length < input.rounds ? { stoppedAfterRound: rounds.length } : {}) };
  if (finalAnswers.length === 0) {
    const failures = rounds.at(-1)?.answers ?? [];
    throw new Error(failures.find((answer) => answer.memberId === owner)?.error ?? failures[0]?.error ?? "no debater answered");
  }

  // 1. Group equivalent answers: by the cluster model when there is one and no judge, else by normalized answer.
  let judgeError: string | undefined;
  let clusters = normalizedClusters(finalAnswers);
  let clusteredBy: SocietyDebateRecord["clusteredBy"] = "normalized";
  if (input.judge === undefined && input.clusterModel !== undefined) {
    try {
      clusters = await modelClusters(input.clusterModel, input.objective, finalAnswers, input.signal);
      clusteredBy = "model";
    } catch (error) {
      if (input.signal?.aborted === true) throw error;
      judgeError = errorText(error);
    }
  }
  const grouped = { clusters, clusteredBy };
  const winnerFor = (kept: SocietyDebateAnswer): SocietyDebateWinner => {
    const cluster = clusters.find((members) => members.includes(kept.memberId)) ?? [kept.memberId];
    return { memberId: kept.memberId, answer: kept.answer, votes: cluster.length, majority: input.majority(clusterVotes(finalAnswers, cluster)) };
  };

  // 2. A host judge names the kept answer.
  if (input.judge !== undefined) {
    try {
      const picked = await input.judge({
        societyId: input.societyId,
        subtaskId: input.subtaskId,
        objective: input.objective,
        owner,
        answers: finalAnswers,
        rounds,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      const kept = finalAnswers.find((answer) => answer.memberId === picked);
      if (kept !== undefined) return { ...base, ...grouped, winner: winnerFor(kept), decidedBy: "judge" };
      judgeError = `debateJudge returned ${JSON.stringify(picked)}, which names no member with a final answer`;
    } catch (error) {
      if (input.signal?.aborted === true) throw error;
      judgeError = `debateJudge threw: ${errorText(error)}`;
    }
  }
  const withError = judgeError !== undefined ? { judgeError } : {};

  // 3. The vote over clusters: a majority decides.
  const tally = tallyClusters(finalAnswers, clusters, owner, input.majority)!;
  if (tally.winner.majority) return { ...base, ...grouped, winner: tally.winner, decidedBy: "vote", ...withError };

  // 4. No majority: keep the owner's answer (or the largest cluster's when the owner gave none) and say so.
  const ownerAnswer = finalAnswers.find((answer) => answer.memberId === owner);
  const keptAnswer = ownerAnswer ?? finalAnswers.find((answer) => answer.memberId === tally.winner.memberId)!;
  const winner = winnerFor(keptAnswer);
  const keptCluster = clusters.find((members) => members.includes(keptAnswer.memberId)) ?? [keptAnswer.memberId];
  const largest = Math.max(...clusters.map((members) => members.length));
  const dissent: SocietyDebateDissent = {
    dissenters: finalAnswers.map((answer) => answer.memberId).filter((id) => !keptCluster.includes(id)),
    reason: `No group of equivalent final answers had a majority (largest ${largest} of ${finalAnswers.length}); ` +
      (ownerAnswer !== undefined ? "the owner's answer was kept." : "the owner gave no final answer, so the largest group's answer was kept."),
  };
  return { ...base, ...grouped, winner, decidedBy: "owner-fallback", dissent, ...withError };
}

// Imported last (imports are hoisted) so the cited line numbers above are unchanged.
import { spendBudgetLedgerForProvider } from "./spend-budget.js";
import { generateViaStream } from "./streaming.js";

// Declared here, after the rest of the module, so the cited line numbers above keep their place.
/** Parallel and consensus early-stop options, merged into `RunSocietyDebateInput` declared above. */
export interface RunSocietyDebateInput {
  /**
   * Run the debaters of each round at once instead of one after another. Each member still sees only
   * the previous round's answers, so the contexts, answers and record match the sequential run for the
   * same `execute`. Answers are recorded in debater order, whatever order the calls finish in.
   */
  readonly parallel?: boolean;
  /**
   * End the debate after a round, before `rounds`, when every debater answered that round and all their
   * answers have one normalized final answer ({@link normalizedSocietyDebateAnswer}). It needs at least
   * two debaters. The check makes no model call. The final-round decision then runs on that round.
   */
  readonly stopOnConsensus?: boolean;
}

/** Early-stop round marker, merged into `SocietyDebateRecord` declared above. */
export interface SocietyDebateRecord {
  /**
   * Present when `stopOnConsensus` ended the debate before its last round: the round whose answers all
   * agreed. `rounds` then holds that many rounds.
   */
  readonly stoppedAfterRound?: number;
}

function societyDebateContextFor(
  input: RunSocietyDebateInput,
  round: number,
  previous: readonly SocietyDebateAnswer[],
  memberId: string,
): SocietyDebateContext {
  const ownPrevious = previous.find((answer) => answer.memberId === memberId && answer.error === undefined);
  return {
    round,
    rounds: input.rounds,
    debaters: [...input.debaters],
    peerAnswers: previous.filter((answer) => answer.memberId !== memberId && answer.error === undefined),
    ...(ownPrevious !== undefined ? { previousAnswer: ownPrevious.answer } : {}),
  };
}

function settleSocietyDebateMember(
  input: RunSocietyDebateInput,
  round: number,
  previous: readonly SocietyDebateAnswer[],
  memberId: string,
): Promise<PromiseSettledResult<string>> {
  return Promise.resolve()
    .then(() => input.execute(memberId, societyDebateContextFor(input, round, previous, memberId)))
    .then(
      (value): PromiseSettledResult<string> => ({ status: "fulfilled", value }),
      (reason: unknown): PromiseSettledResult<string> => ({ status: "rejected", reason }),
    );
}

function societyDebateAnswerFrom(
  input: RunSocietyDebateInput,
  memberId: string,
  settled: PromiseSettledResult<string>,
): SocietyDebateAnswer {
  if (settled.status === "fulfilled") {
    return settled.value.trim().length > 0
      ? { memberId, answer: settled.value }
      : { memberId, answer: "", error: EMPTY_ANSWER };
  }
  if (input.signal?.aborted === true) throw settled.reason;
  return { memberId, answer: "", error: errorText(settled.reason) };
}

function isSocietyDebateConsensus(debaters: readonly string[], answers: readonly SocietyDebateAnswer[]): boolean {
  return debaters.length >= 2
    && answers.length === debaters.length
    && answers.every((answer) => answer.error === undefined)
    && normalizedClusters(answers).length === 1;
}

async function runPacedSocietyDebateRounds(input: RunSocietyDebateInput): Promise<SocietyDebateRound[]> {
  const rounds: SocietyDebateRound[] = [];
  for (let round = 1; round <= input.rounds; round++) {
    const previous = rounds.at(-1)?.answers ?? [];
    const answers: SocietyDebateAnswer[] = [];
    if (input.parallel === true) {
      const settled = await Promise.all(input.debaters.map((memberId) => settleSocietyDebateMember(input, round, previous, memberId)));
      input.debaters.forEach((memberId, index) => answers.push(societyDebateAnswerFrom(input, memberId, settled[index]!)));
    } else {
      for (const memberId of input.debaters) answers.push(societyDebateAnswerFrom(input, memberId, await settleSocietyDebateMember(input, round, previous, memberId)));
    }
    rounds.push({ round, answers });
    if (input.stopOnConsensus === true && round < input.rounds && isSocietyDebateConsensus(input.debaters, answers)) break;
  }
  return rounds;
}
import { textStart } from "./society-text-cut.js";
