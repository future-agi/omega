/**
 * society-criterion-contract — omega-delegate-society/v0
 *
 * ONE definition of what makes a declared society success criterion MACHINE-CHECKABLE.
 *
 * The parser used to live only in the host verifier (the hosted product's `agent-toolkit.ts`), so fan-out ADMISSION
 * could not see it: a root could author a criterion the verifier structurally cannot confirm, spend the
 * task's one delegation, and get an all-advisory result back. Measured over ~150 criteria in the durable
 * task log, one delegation verified 0 of 56 for exactly this reason.
 *
 * Admission now asks the SAME question the verifier will ask, by calling the SAME function. Nothing here
 * loosens verification — it is the host's expression, moved, so the gate and the check cannot drift.
 *
 * @module society-criterion-contract
 */

/** Upper bound on quoted claims read out of one criterion. */
const SOCIETY_CRITERION_MAX_EXACT_CLAIMS = 16;

/** A single quote that is not an apostrophe inside a word: no letter or digit on one side of it. */
const SOCIETY_CRITERION_LOOSE_SINGLE_QUOTE = /(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/u;

/**
 * A child may express a machine-checkable conjunction as quoted exact text. This remains fail-closed:
 * every quoted claim must occur in successful allowlisted host-tool output, and model narration is ignored.
 *
 * Moved from the host verifier (`managedExactEvidenceClaims`), which now calls this. Claims are read only from a
 * criterion that names exactness (`exact`, `exactly` or `verbatim`) and whose quoting is WELL-FORMED:
 *
 *  - A quote mark is a double quote, a backtick, or a single quote that is not an apostrophe inside a word.
 *    A single quote with a letter or digit on both sides (`the author's title`, `O'Brien`) is an apostrophe.
 *  - Read left to right, a double quote or backtick opens a claim that the next same mark on the same line
 *    closes. A single quote opens a claim only when no letter or digit comes before it, and the claim is
 *    closed by the next single quote on the same line that no letter or digit follows.
 *  - The quoting is well-formed when every quote mark opens or closes a claim (none is left over, such as the
 *    plural possessive in `authors'` or an unterminated quote); when every claim has text other than spaces and
 *    at most 4,096 characters; and when no claim holds its own mark, except an apostrophe inside a word.
 *
 * A criterion whose quoting is not well-formed reads no claims at all, so fan-out admission
 * ({@link societyCriterionIsMachineCheckable}) refuses it unless it is a bare literal. Example:
 * `exactly authors' 'A'` reads none (the quote after `authors` closes nothing); `exactly 'A'`, `exactly "A"`
 * and `the author's exact title 'Dune'` read `A`, `A` and `Dune`. At most 16 distinct claims are kept, in order.
 */
export function societyCriterionExactClaims(successCriterion: string): readonly string[] {
  if (!/\b(?:exact(?:ly)?|verbatim)\b/i.test(successCriterion)) return [];
  const quote = /(["`])([^\r\n]{1,4096}?)\1|(?<![\p{L}\p{N}])'([^\r\n]{1,4096}?)'(?![\p{L}\p{N}])/gu;
  const read: string[] = [];
  // The text outside the claims, each claim replaced by a space (its quote marks are not letters or digits,
  // so a space keeps what borders the remaining text). A quote mark left in it closes or opens nothing.
  let outside = "";
  let last = 0;
  for (const match of successCriterion.matchAll(quote)) {
    const mark = match[1];
    const content = match[2] ?? match[3] ?? "";
    const ownMark = mark !== undefined ? content.includes(mark) : SOCIETY_CRITERION_LOOSE_SINGLE_QUOTE.test(content);
    if (ownMark || content.trim().length === 0) return [];
    read.push(content.trim());
    outside += `${successCriterion.slice(last, match.index)} `;
    last = match.index + match[0].length;
  }
  outside += successCriterion.slice(last);
  if (/["`]/.test(outside) || SOCIETY_CRITERION_LOOSE_SINGLE_QUOTE.test(outside)) return [];
  const claims: string[] = [];
  for (const claim of read) {
    if (claims.includes(claim)) continue;
    claims.push(claim);
    if (claims.length >= SOCIETY_CRITERION_MAX_EXACT_CLAIMS) break;
  }
  return claims;
}

/** Words after which a quoted text is something to run, not something to write. */
const RUN_WORD =
  "(?<!\\b(?:the|a|an|this|that|each|every|first|last|test)\\s+)(?:run(?:s|ning)?|ran|execut(?:e|es|ed|ing)|invok(?:e|es|ed|ing))";
const FILLER =
  "(?:[\\s(]+(?:exactly|exact|verbatim|the|a|an|this|these|following|only|just|first|then|shell|terminal|commands?))*[\\s(]*";
const RUN_BEFORE = new RegExp(`\\b${RUN_WORD}${FILLER}$`, "iu");
const RUN_AFTER = new RegExp(
  "^[\\s,)]*(?:commands?\\s+)?(?:(?:is|was|are|were|has been|have been|gets?)\\s+)?(?:successfully\\s+)?(?:run|ran|executed|invoked)\\b",
  "iu",
);
const WITH_BEFORE = new RegExp(`\\b(?:with|using|via|by|through)${FILLER}$`, "iu");
/** A line that starts with a program people type in a terminal, and whose name is no ordinary word ("test", "make"). */
const SHELL_LINE =
  /^(?:sudo\s+)?(?:rm|ls|mv|cp|cat|mkdir|rmdir|touch|chmod|grep|sed|awk|curl|bash|sh|git|npm|npx|pnpm|yarn|python3?|pytest|docker|cargo)(?:\s|$)/u;
const JOINS_COMMANDS = /^[\s,]*(?:(?:and|then|or|&&)[\s,]*)*(?:exactly\s+)?$/iu;

/**
 * The quoted claims of a criterion that a member's own text can show ({@link societyCriterionExactClaims} without the
 * commands). `after running exactly "rm -f draft.md"` names a step: a member that ran it and answers "The draft is
 * gone" met the criterion, and its text need not repeat the command. A quote counts as a command when the criterion
 * says to run it, or when it is reached `with`, `using` or `by` a line that starts with a common terminal program;
 * another such line joined to it by "and" or "then" is one too. `the answer names the command exactly "npm test"` stays
 * a claim: when the wording leaves it open, the text is checked.
 */
export function societyCriterionTextClaims(successCriterion: string): readonly string[] {
  const claims = societyCriterionExactClaims(successCriterion);
  if (claims.length === 0) return claims;
  const commands = new Set<string>();
  const written = new Set<string>();
  let from = 0;
  let afterCommand = false;
  for (;;) {
    const next = nextQuotedClaim(successCriterion, claims, from);
    if (next === undefined) break;
    const before = successCriterion.slice(from, next.start);
    const isCommand: boolean =
      RUN_BEFORE.test(before) ||
      RUN_AFTER.test(successCriterion.slice(next.end)) ||
      (WITH_BEFORE.test(before) && SHELL_LINE.test(next.claim)) ||
      (afterCommand && JOINS_COMMANDS.test(before) && SHELL_LINE.test(next.claim));
    (isCommand ? commands : written).add(next.claim);
    afterCommand = isCommand;
    from = next.end;
  }
  return claims.filter((claim) => written.has(claim) || !commands.has(claim));
}

/** The first of `claims` that stands between quote marks at or after `from`; `start` and `end` include the marks. */
function nextQuotedClaim(
  criterion: string,
  claims: readonly string[],
  from: number,
): { readonly claim: string; readonly start: number; readonly end: number } | undefined {
  let first: { readonly claim: string; readonly start: number; readonly end: number } | undefined;
  for (const claim of claims)
    for (let at = criterion.indexOf(claim, from); at > 0; at = criterion.indexOf(claim, at + 1)) {
      const open = criterion.slice(from, at).trimEnd();
      const rest = criterion.slice(at + claim.length);
      const close = rest.length - rest.trimStart().length;
      const mark = open.at(-1);
      if (mark === undefined || !"\"'`".includes(mark) || rest.trimStart()[0] !== mark) continue;
      const start = from + open.length - 1;
      if (first === undefined || start < first.start)
        first = { claim, start, end: at + claim.length + close + 1 };
      break;
    }
  return first;
}

/**
 * True when a declared success criterion names at least one literal string the verifier can look for in
 * the member's own successful tool output. Exactly two shapes qualify, because exactly two shapes are
 * things the verifier can satisfy:
 *
 *  1. QUOTED EXACT CLAIMS — `exactly "package.json"`. Each quoted claim is searched for individually.
 *  2. A BARE LITERAL — the criterion is itself the string to find, with no whitespace (`.omega`,
 *     `agent-loop.tools.v1.json`). The verifier's weaker path looks for the WHOLE criterion inside a
 *     tool-output value, and that can only land when the criterion is the literal.
 *
 * Everything else is an English description. A multi-word criterion carrying no quotes is at best
 * ambiguous — the author can always say `exactly "hello world"` instead, which is strictly better — and
 * at worst is a property of the member's PROSE ("a single paragraph of about 60 words"), which the
 * verifier never reads. Those are refused at admission, while re-authoring is still possible.
 */
export function societyCriterionIsMachineCheckable(successCriterion: string): boolean {
  if (societyCriterionExactClaims(successCriterion).length > 0) return true;
  const bare = successCriterion.trim();
  return bare.length > 0 && !/\s/.test(bare);
}
