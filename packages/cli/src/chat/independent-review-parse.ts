import type {
  IndependentReviewFinding,
  IndependentReviewFindingSeverity,
  IndependentReviewVerdict
} from "./independent-review.js";

/**
 * The findings and the summary in a reviewer's free text. Pure and deterministic, so the receipt is reproducible from
 * the same answer: bulleted lines tagged with a severity keyword become findings, with a trailing `file.ext:line`
 * reference when there is one. A verdict is never read here, see {@link readCodedVerdict}.
 */
export function parseIndependentReviewText(text: string): {
  readonly findings: readonly IndependentReviewFinding[];
  readonly summary?: string;
} {
  let summary: string | undefined;
  const findings: IndependentReviewFinding[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.length === 0) {
      continue;
    }
    const said = summary === undefined ? summaryOf(line) : undefined;
    if (said !== undefined) {
      summary = said.trim();
      continue;
    }
    const finding = parseFindingLine(line);
    if (finding !== undefined) {
      findings.push(finding);
    }
  }
  return {
    findings,
    ...(summary !== undefined ? { summary } : {})
  };
}

/** What stands after `Summary:` in a trimmed line, without the markup around it. */
function summaryOf(line: string): string | undefined {
  const head = /^[*_`#\s]*summary[*_`]*\s*[:\-]/iu.exec(line);
  if (head === null) return undefined;
  const rest = line.slice(head[0].length).trimStart();
  const text = rest.replace(/^[*_`]+\s*/u, "") || rest.slice(-1);
  return text.length === 0 || /[\r\u2028\u2029]/u.test(text) ? undefined : text;
}

/**
 * The verdict of the review that was given `code`. "pass" only when the last line is `VERDICT <code>: pass` and no other
 * line has the word "verdict", the code or an unclear blocking finding; "fail" when a line is `VERDICT <code>: fail`. Markup around the line and a full
 * stop at its end do not count. Everything else, also a line with both words or a verdict without the code, is no
 * verdict (undefined).
 */
export function readCodedVerdict(text: string, code: string): IndependentReviewVerdict | undefined {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/[*_`#>]/gu, "").trim().toLowerCase())
    .filter((line) => line.length > 0);
  const coded = (line: string): string | undefined => {
    const start = `verdict ${code.toLowerCase()}:`;
    return line.startsWith(start) ? line.slice(start.length).trim().replace(/\.$/u, "") : undefined;
  };
  if (lines.some((line) => coded(line) === "fail")) return "fail";
  const other = lines.slice(0, -1).some((line) => line.includes(code.toLowerCase()) || /\bverdict\b/u.test(line));
  return !other && !hasUnclearBlocking(text) && coded(lines.at(-1) ?? "") === "pass" ? "pass" : undefined;
}

const NOTHING = /^(?:none|nothing|n\/a|0|no (?:blocking |critical )?(?:findings?|issues?|problems?))(?: found)?\W*$/iu;
/** The words that say there is no blocking finding. */
const NO_BLOCKING = new RegExp(
  [
    String.raw`\b(?:no|0|zero|without)(?: (?:blocking|critical|high|medium|major|serious|severity|other|new|known|or|and)[,/]?){1,6} (?:findings?|issues?|problems?|blockers?)\b`,
    String.raw`\b(?:no|0|zero|without) blockers?\b`,
    String.raw`\b(?:non-?|not (?:a )?)(?:blocking|blocker|critical)\b`,
    String.raw`\b(?:blocking|blockers?|critical|high)(?: (?:findings?|issues?|problems?))?\W*(?:none|nothing|n\/a|0|no (?:findings?|issues?|problems?))(?: found)?\W*$`
  ].join("|"),
  "giu"
);
/** "high" is an everyday word, so it counts only where a severity stands: first in the line, in brackets or in a table. */
const BLOCKING_WORD = /\b(?:blocking|blockers?|critical)\b|^\W*(?:\d+\W+)?high\b|[[(|][^\w[(|]*high\W*[\])|]|\bseverity\W+high\b/iu;
const BLOCKING_MARK = /[[(|][^\w[(|]*(?:blocking|blocker|critical|high)\W*[\])|]|\bseverity\W+(?:blocking|blocker|critical|high)\b/iu;

/**
 * Whether a line may be a blocking finding that {@link parseIndependentReviewText} did not read as one, whatever its
 * form. A "pass" beside it is not clear. A warning about, say, a blocking call is a warning.
 */
export function hasUnclearBlocking(text: string): boolean {
  return text.split(/\r?\n/u).some((line) => {
    const plain = line.replace(/[*_`#>\s]+/gu, " ").replace(NO_BLOCKING, " ");
    if (!BLOCKING_WORD.test(plain)) return false;
    const read = parseFindingLine(line.trim())?.severity;
    return read === undefined || (read !== "blocking" && BLOCKING_MARK.test(plain));
  });
}

function parseFindingLine(line: string): IndependentReviewFinding | undefined {
  const bullet = /^[>\s]*(?:[-*•+–]|\d+[.)])\s+(?!\s)(?:\[[ x]?\]\s+(?!\s))?(.*)$/iu.exec(line);
  const unmarked = (bullet?.[1] ?? line).replace(/^[*_`#>\s]+/u, "").replace(/^(\[?\w+\]?)[*_`]+(\s*[:\-–—]?)[*_`]*/u, "$1$2");
  const tagMatch = /^(?:\[(blocking|critical|high|warning|medium|info|low|minor|nit)\]\s*(?!\s)[:\-–—]?|(blocking|critical|high|warning|medium|info|low|minor|nit)\s*[:\-–—])\s*(?!\s)(.*)$/iu.exec(unmarked);
  if (tagMatch === null) {
    return undefined;
  }
  const severity = severityFromWord(tagMatch[1] ?? tagMatch[2] ?? "");
  const body = (tagMatch[3] ?? "").trim();
  if (severity === undefined || body.length === 0 || NOTHING.test(body)) {
    return undefined;
  }
  const ref = /(?:^|[\s(])([\w./+-]+\.[A-Za-z0-9]+):(\d+)/u.exec(body);
  const file = ref?.[1];
  const lineNo = ref?.[2] !== undefined ? Number.parseInt(ref[2], 10) : undefined;
  return {
    severity,
    summary: body,
    ...(file !== undefined ? { file } : {}),
    ...(lineNo !== undefined && Number.isFinite(lineNo) ? { line: lineNo } : {})
  };
}

function severityFromWord(word: string): IndependentReviewFindingSeverity | undefined {
  const normalized = word.trim().toLowerCase();
  if (normalized === "blocking" || normalized === "critical" || normalized === "high") {
    return "blocking";
  }
  if (normalized === "warning" || normalized === "medium") {
    return "warning";
  }
  if (normalized === "info" || normalized === "low" || normalized === "minor" || normalized === "nit") {
    return "info";
  }
  return undefined;
}
