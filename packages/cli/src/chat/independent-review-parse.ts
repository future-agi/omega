import type {
  IndependentReviewFinding,
  IndependentReviewFindingSeverity,
  IndependentReviewVerdict
} from "./independent-review.js";

/**
 * Parse a fresh society delegate's free-text review into a structured verdict + findings. Pure and
 * deterministic so the verdict receipt is reproducible from the same delegate output: a
 * `VERDICT: pass|fail` (or approved / changes-requested / reject) line sets the verdict; bulleted
 * lines tagged with a severity keyword become findings; a trailing `file.ext:line` reference is
 * captured when present. Used when the delegate returns text without structured fields.
 */
export function parseIndependentReviewText(text: string): {
  readonly verdict?: IndependentReviewVerdict;
  readonly findings: readonly IndependentReviewFinding[];
  readonly summary?: string;
} {
  let verdict: IndependentReviewVerdict | undefined;
  let summary: string | undefined;
  const findings: IndependentReviewFinding[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.length === 0) {
      continue;
    }
    const verdictMatch = /^(?:verdict|result|status)\s*[:\-]\s*(.+)$/iu.exec(line);
    if (verdictMatch !== null && verdict === undefined) {
      verdict = verdictFromWord(verdictMatch[1] ?? "");
      continue;
    }
    const summaryMatch = summary === undefined ? /^summary\s*[:\-]\s*(.+)$/iu.exec(line) : null;
    if (summaryMatch?.[1] !== undefined) {
      summary = summaryMatch[1].trim();
      continue;
    }
    const finding = parseFindingLine(line);
    if (finding !== undefined) {
      findings.push(finding);
    }
  }
  return {
    ...(verdict !== undefined ? { verdict } : {}),
    findings,
    ...(summary !== undefined ? { summary } : {})
  };
}

export function verdictFromWord(word: string): IndependentReviewVerdict | undefined {
  const normalized = word.trim().toLowerCase();
  if (/^(pass|passed|approve|approved|lgtm|ok|clean|no findings)\b/u.test(normalized)) {
    return "pass";
  }
  if (/^(fail|failed|reject|rejected|changes[\s_-]?requested|block|blocked|needs[\s_-]?changes)\b/u.test(normalized)) {
    return "fail";
  }
  return undefined;
}

function parseFindingLine(line: string): IndependentReviewFinding | undefined {
  const bullet = /^(?:[-*•]|\d+[.)])\s+(.*)$/u.exec(line);
  const tagMatch = /^\[?(blocking|critical|high|warning|medium|info|low|minor|nit)\]?\s*[:\-]?\s*(.*)$/iu.exec(
    bullet?.[1] ?? line
  );
  if (tagMatch === null) {
    return undefined;
  }
  const severity = severityFromWord(tagMatch[1] ?? "");
  const body = (tagMatch[2] ?? "").trim();
  if (severity === undefined || body.length === 0) {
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
