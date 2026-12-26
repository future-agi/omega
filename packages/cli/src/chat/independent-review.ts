import { createHash } from "node:crypto";
import { parseIndependentReviewText } from "./independent-review-parse.js";

/**
 * Independent reviewer (W3-13). `/review --independent` routes the current diff through a
 * FRESH-CONTEXT delegate — a reviewer that shares no conversation history with the author
 * turn, so its verdict is an independent second opinion rather than the same model grading its own
 * work. The verdict is a typed receipt bound to the sha-256 hash of the exact diff reviewed, stored
 * in the artifact store (see `createDelegatedWorkArtifactSink` in `independent-review-artifact-sink`).
 * Everything here is pure and injectable: the delegate and the artifact sink are supplied by the
 * caller (a fake delegate + an in-memory store in tests, a real reviewer run + the on-disk store
 * when wired live), so no network is required to exercise the engine.
 */

export const INDEPENDENT_REVIEW_RECEIPT_PROTOCOL = "omega-independent-review-receipt/v0" as const;

/** Default cap on the diff embedded in the delegate prompt so a huge diff cannot blow its context. */
export const INDEPENDENT_REVIEW_DIFF_CHAR_CAP = 120_000;

/** How long a review may take. After that it has no verdict. */
export const INDEPENDENT_REVIEW_DEFAULT_TIMEOUT_MS = 5 * 60_000;

export type IndependentReviewVerdict = "pass" | "fail";
export type IndependentReviewFindingSeverity = "blocking" | "warning" | "info";

export interface IndependentReviewFinding {
  readonly severity: IndependentReviewFindingSeverity;
  readonly summary: string;
  readonly file?: string;
  readonly line?: number;
}

export interface IndependentReviewStat {
  readonly files: number;
  readonly insertions: number;
  readonly deletions: number;
}

/** Caller-attested description of the reviewer. `freshContext` is true only when the delegate was
 *  genuinely spawned with no shared history — the receipt reflects the caller's honest claim. */
export interface IndependentReviewReviewer {
  readonly label: string;
  readonly freshContext: boolean;
  readonly model?: string;
}

export interface IndependentReviewArtifactInfo {
  readonly stored: boolean;
  readonly id?: string;
  readonly artifactId?: string;
  readonly kind?: string;
  readonly ref?: string;
  readonly error?: string;
}

export interface IndependentReviewReceipt {
  readonly protocol: typeof INDEPENDENT_REVIEW_RECEIPT_PROTOCOL;
  readonly receiptId: string;
  readonly reviewedAt: string;
  readonly reviewer: {
    readonly kind: "society-delegate";
    readonly freshContext: boolean;
    readonly label: string;
    readonly model?: string;
  };
  readonly scope: string;
  readonly focus?: string;
  readonly diff: {
    readonly hash: string;
    readonly algorithm: "sha256";
    readonly files: number;
    readonly insertions: number;
    readonly deletions: number;
    readonly chars: number;
    readonly reviewedChars: number;
    readonly truncated: boolean;
    /** The changed files the reviewer did not read, or not to their end. */
    readonly unreadFiles?: readonly string[];
  };
  /** How long the reviewer took. */
  readonly elapsedMs?: number;
  readonly verdict: IndependentReviewVerdict;
  readonly passed: boolean;
  readonly findings: readonly IndependentReviewFinding[];
  readonly findingCount: number;
  readonly blockingCount: number;
  readonly summary: string;
  readonly artifact: IndependentReviewArtifactInfo;
}

export interface IndependentReviewRequest {
  /** The full diff under review — hashed whole to bind the verdict to this exact change set. */
  readonly diff: string;
  /** A short scope label for the receipt (e.g. "uncommitted", "base main"). */
  readonly scope: string;
  readonly focus?: string;
  readonly stat: IndependentReviewStat;
  /** Changed files that `diff` leaves out. */
  readonly leftOutFiles?: readonly string[];
  /** Cap on the diff shown to the delegate; the hash still covers the full diff. */
  readonly promptCharCap?: number;
  /** The most time to wait for the delegate. */
  readonly timeoutMs?: number;
}

export interface IndependentReviewDelegateRequest {
  /** The (possibly capped) diff the delegate reviews. */
  readonly diff: string;
  /** sha-256 of the FULL diff under review — the binding identity. */
  readonly diffHash: string;
  readonly scope: string;
  readonly focus?: string;
  readonly stat: IndependentReviewStat;
  readonly truncated: boolean;
  /** The changed files that `diff` does not show, or not to their end. */
  readonly unreadFiles?: readonly string[];
  /** Aborted when the time is up; a delegate passes it to its model call. */
  readonly signal: AbortSignal;
}

export interface IndependentReviewDelegateOutput {
  /** The delegate's raw review text: findings and summary are read from it when absent here, a verdict never. */
  readonly text: string;
  /** What the reviewer decided. Absent: it gave no verdict, and only a blocking finding makes one ("fail"). */
  readonly verdict?: IndependentReviewVerdict;
  /** Why there is no verdict, in words for the person, when `verdict` is absent for a known reason. */
  readonly noVerdictReason?: string;
  readonly findings?: readonly IndependentReviewFinding[];
  readonly summary?: string;
  readonly model?: string;
}

export interface IndependentReviewDelegate {
  review(request: IndependentReviewDelegateRequest): Promise<IndependentReviewDelegateOutput>;
}

/** The verdict content persisted as an artifact (the receipt embeds the returned ref). */
export interface IndependentReviewVerdictArtifact {
  readonly diffHash: string;
  readonly scope: string;
  readonly verdict: IndependentReviewVerdict;
  readonly passed: boolean;
  readonly findings: readonly IndependentReviewFinding[];
  readonly summary: string;
  readonly reviewedAt: string;
  readonly reviewer: IndependentReviewReviewer;
}

export interface IndependentReviewArtifactRef {
  readonly id: string;
  readonly artifactId?: string;
  readonly kind?: string;
  readonly ref?: string;
}

export interface IndependentReviewArtifactSink {
  store(verdict: IndependentReviewVerdictArtifact): Promise<IndependentReviewArtifactRef>;
}

export interface RunIndependentReviewInput {
  readonly request: IndependentReviewRequest;
  readonly delegate: IndependentReviewDelegate;
  readonly reviewer: IndependentReviewReviewer;
  readonly artifactSink?: IndependentReviewArtifactSink;
  readonly now?: () => Date;
}

export interface IndependentReviewRunResult {
  readonly receipt: IndependentReviewReceipt;
  readonly json: string;
  readonly human: string;
}

/** Surface-facing request: the raw scope body (control flags stripped) + the output mode. */
export interface IndependentReviewRunnerRequest {
  readonly scope: string;
  readonly json: boolean;
  /** Optional workspace-relative review criteria file supplied by `/review --rubric <file>`. */
  readonly rubric?: string;
}

/**
 * Surface-facing result. `ok:false` (with `reason`) means no diff was available to review, or, with `noVerdict`, that
 * the reviewer gave no verdict; `answer` is then what it did say.
 */
export interface IndependentReviewRunnerResult {
  readonly ok: boolean;
  readonly noVerdict?: true;
  readonly answer?: string;
  readonly human?: string;
  readonly json?: string;
  readonly receipt?: IndependentReviewReceipt;
  readonly reason?: string;
}

/**
 * The `/review --independent` entry point wired at the live seam: it resolves the diff for the scope,
 * runs a fresh-context reviewer over it, and stores the verdict artifact. Injected
 * so the slash surface stays pure and no network is needed in tests.
 */
export type IndependentReviewRunner = (
  request: IndependentReviewRunnerRequest
) => Promise<IndependentReviewRunnerResult>;

/** The one separate reviewer, as its tool rows name it. */
export const INDEPENDENT_REVIEWER_ID = "independent-reviewer";

/** sha-256 hex of the diff bytes — the identity the verdict is bound to. */
export function computeDiffHash(diff: string): string {
  return createHash("sha256").update(diff, "utf8").digest("hex");
}

const SEVERITY_ORDER: Record<IndependentReviewFindingSeverity, number> = {
  blocking: 0,
  warning: 1,
  info: 2
};

/** The review ended without a verdict, so there is none to report or to store. */
export class NoReviewVerdict extends Error {
  constructor(
    reason: string,
    /** What the reviewer did answer. */
    readonly answer?: string
  ) {
    super(reason);
  }
}

/**
 * Resolve verdict + findings + summary from the delegate's output. A blocking finding is always a "fail", and only the
 * delegate's own `verdict` can be a "pass". Throws {@link NoReviewVerdict} when there is neither.
 */
export function deriveIndependentReviewVerdict(output: IndependentReviewDelegateOutput): {
  readonly verdict: IndependentReviewVerdict;
  readonly findings: readonly IndependentReviewFinding[];
  readonly summary: string;
} {
  const parsed = parseIndependentReviewText(output.text ?? "");
  const findings = normalizeFindings(output.findings ?? parsed.findings);
  const blocking = findings.some((finding) => finding.severity === "blocking");
  const verdict = blocking ? "fail" : output.verdict;
  if (verdict === undefined) {
    throw new NoReviewVerdict(output.noVerdictReason ?? "the reviewer's answer has no clear verdict", output.text);
  }
  const summary = firstNonEmpty([
    output.summary,
    parsed.summary,
    verdict === "pass"
      ? `Independent review found no blocking issues (${findings.length} note${findings.length === 1 ? "" : "s"}).`
      : `Independent review requested changes (${findings.filter((f) => f.severity === "blocking").length} blocking).`
  ]);
  return { verdict, findings, summary };
}

function normalizeFindings(findings: readonly IndependentReviewFinding[]): readonly IndependentReviewFinding[] {
  return [...findings]
    .filter((finding) => finding.summary.trim().length > 0)
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

function firstNonEmpty(values: readonly (string | undefined)[]): string {
  for (const value of values) {
    if (value !== undefined && value.trim().length > 0) {
      return value.trim();
    }
  }
  return "";
}

export interface BuildIndependentReviewReceiptInput {
  readonly diffHash: string;
  readonly stat: IndependentReviewStat;
  readonly diffChars: number;
  readonly reviewedChars: number;
  readonly truncated: boolean;
  readonly unreadFiles?: readonly string[];
  readonly scope: string;
  readonly focus?: string;
  readonly reviewer: IndependentReviewReviewer;
  readonly elapsedMs?: number;
  readonly verdict: IndependentReviewVerdict;
  readonly findings: readonly IndependentReviewFinding[];
  readonly summary: string;
  readonly reviewedAt: string;
  readonly artifact: IndependentReviewArtifactInfo;
}

/** Assemble the typed verdict receipt bound to the diff hash. Pure. */
export function buildIndependentReviewReceipt(input: BuildIndependentReviewReceiptInput): IndependentReviewReceipt {
  const findings = normalizeFindings(input.findings);
  const blockingCount = findings.filter((finding) => finding.severity === "blocking").length;
  return {
    protocol: INDEPENDENT_REVIEW_RECEIPT_PROTOCOL,
    receiptId: `independent-review-${input.diffHash.slice(0, 16)}`,
    reviewedAt: input.reviewedAt,
    reviewer: {
      kind: "society-delegate",
      freshContext: input.reviewer.freshContext,
      label: input.reviewer.label,
      ...(input.reviewer.model !== undefined ? { model: input.reviewer.model } : {})
    },
    scope: input.scope,
    ...(input.focus !== undefined && input.focus.length > 0 ? { focus: input.focus } : {}),
    diff: {
      hash: input.diffHash,
      algorithm: "sha256",
      files: input.stat.files,
      insertions: input.stat.insertions,
      deletions: input.stat.deletions,
      chars: input.diffChars,
      reviewedChars: input.reviewedChars,
      truncated: input.truncated,
      ...(input.unreadFiles !== undefined ? { unreadFiles: input.unreadFiles } : {})
    },
    ...(input.elapsedMs !== undefined ? { elapsedMs: input.elapsedMs } : {}),
    verdict: input.verdict,
    passed: input.verdict === "pass",
    findings,
    findingCount: findings.length,
    blockingCount,
    summary: input.summary,
    artifact: input.artifact
  };
}

/** The files of a git diff in its order, each with its part of the text. */
export function diffParts(diff: string): readonly { readonly file: string; readonly text: string; readonly end: number }[] {
  // Only "\n" ends a line of git's own: a changed line can have any other line break in it.
  const starts = [...diff.matchAll(/(?<![^\n])diff --git ([^\n]+)/gu)];
  return starts.map((match, index) => {
    const end = starts[index + 1]?.index ?? diff.length;
    return {
      file: /^"?a\/([^\n]+?)"? "?b\/\1"?$/u.exec(match[1]!)?.[1] ?? match[1]!,
      text: diff.slice(match.index, end),
      end
    };
  });
}

/** What git shows in place of a change it does not print: a binary file, or another repository's commit. */
const CHANGE_NOT_SHOWN = /(?<![^\n])(?:Binary files [^\n]* differ|GIT binary patch|(?:index \S+|new file mode|deleted file mode) 160000)(?![^\n])/u;

/** The files whose change is not whole within the first `chars` characters of a git diff. */
export function filesNotShown(diff: string, chars: number): readonly string[] {
  return diffParts(diff)
    .filter((part) => part.end > chars || CHANGE_NOT_SHOWN.test(part.text.split("\n@@ ")[0]!))
    .map((part) => part.file);
}

/** File names for one line of text: the first ten, and how many more there are. */
export function fileList(files: readonly string[]): string {
  const more = files.length - 10;
  return `${files.slice(0, 10).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/**
 * Orchestrate an independent review: hash the full diff, hand a capped copy to the fresh-context
 * delegate, derive a typed verdict, persist it as an artifact (best-effort, honestly recorded), and
 * return the receipt in both machine and human forms. A delegate that does not answer in time gives no verdict, also
 * when it ignores the abort: then there is no receipt, and a later answer counts for nothing.
 */
export async function runIndependentReview(input: RunIndependentReviewInput): Promise<IndependentReviewRunResult> {
  const now = input.now ?? (() => new Date());
  const reviewedAt = now().toISOString();
  const fullDiff = input.request.diff;
  const diffHash = computeDiffHash(fullDiff);
  const cap = input.request.promptCharCap ?? INDEPENDENT_REVIEW_DIFF_CHAR_CAP;
  const reviewedDiff = fullDiff.length > cap ? textStart(fullDiff, cap) : fullDiff;
  const truncated = reviewedDiff.length < fullDiff.length;
  const unreadFiles = [...new Set([...filesNotShown(fullDiff, cap), ...(input.request.leftOutFiles ?? [])])];
  const unread = unreadFiles.length > 0 ? { unreadFiles } : {};

  const startedAt = Date.now();
  const output = await withinTime(input.request.timeoutMs ?? INDEPENDENT_REVIEW_DEFAULT_TIMEOUT_MS, (signal) => input.delegate.review({
    diff: reviewedDiff,
    diffHash,
    scope: input.request.scope,
    ...(input.request.focus !== undefined ? { focus: input.request.focus } : {}),
    stat: input.request.stat,
    truncated,
    ...unread,
    signal
  }));
  const elapsedMs = Math.max(0, Date.now() - startedAt);

  const { verdict, findings, summary } = deriveIndependentReviewVerdict(output);
  const resolvedModel = output.model ?? input.reviewer.model;
  const reviewer: IndependentReviewReviewer = {
    label: input.reviewer.label,
    freshContext: input.reviewer.freshContext,
    ...(resolvedModel !== undefined ? { model: resolvedModel } : {})
  };

  const artifact = await storeVerdict(input.artifactSink, {
    diffHash,
    scope: input.request.scope,
    verdict,
    passed: verdict === "pass",
    findings,
    summary,
    reviewedAt,
    reviewer
  });

  const receipt = buildIndependentReviewReceipt({
    diffHash,
    stat: input.request.stat,
    diffChars: fullDiff.length,
    reviewedChars: reviewedDiff.length,
    truncated,
    ...unread,
    scope: input.request.scope,
    ...(input.request.focus !== undefined ? { focus: input.request.focus } : {}),
    reviewer,
    elapsedMs,
    verdict,
    findings,
    summary,
    reviewedAt,
    artifact
  });

  return {
    receipt,
    json: `${JSON.stringify({ independentReview: receipt })}\n`,
    human: formatIndependentReviewReceipt(receipt)
  };
}

/** Runs `work` with a signal for its deadline, and ends with {@link NoReviewVerdict} when that passes first. */
async function withinTime<T>(timeoutMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("Independent review timeoutMs must be a finite number greater than zero");
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new NoReviewVerdict("the reviewer did not finish in time"));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([late, work(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}

function formatSeconds(milliseconds: number): string {
  return `${Number((milliseconds / 1_000).toFixed(1))} s`;
}

async function storeVerdict(
  sink: IndependentReviewArtifactSink | undefined,
  verdict: IndependentReviewVerdictArtifact
): Promise<IndependentReviewArtifactInfo> {
  if (sink === undefined) {
    return { stored: false };
  }
  try {
    const ref = await sink.store(verdict);
    return {
      stored: true,
      id: ref.id,
      ...(ref.artifactId !== undefined ? { artifactId: ref.artifactId } : {}),
      ...(ref.kind !== undefined ? { kind: ref.kind } : {}),
      ...(ref.ref !== undefined ? { ref: ref.ref } : {})
    };
  } catch (error) {
    return { stored: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Human render for the non-JSON surface. */
export function formatIndependentReviewReceipt(receipt: IndependentReviewReceipt): string {
  const glyph = receipt.passed ? "✓" : "✗";
  const verdictWord = receipt.passed ? "pass" : "changes requested";
  const context = receipt.reviewer.freshContext ? "fresh-context" : "shared-context";
  const lines: string[] = [
    "",
    `  ${glyph} independent review: ${verdictWord} · ${context} reviewer`,
    `  diff: sha256 ${receipt.diff.hash.slice(0, 12)} · ${receipt.diff.files} file${receipt.diff.files === 1 ? "" : "s"}, +${receipt.diff.insertions}/-${receipt.diff.deletions} (${receipt.scope})`,
    ...(receipt.diff.unreadFiles !== undefined ? [`  not read, or not to its end: ${fileList(receipt.diff.unreadFiles)}`] : []),
    ...(receipt.elapsedMs !== undefined ? [`  elapsed: ${formatSeconds(receipt.elapsedMs)}`] : []),
    `  summary: ${receipt.summary}`
  ];
  if (receipt.findings.length > 0) {
    lines.push(`  findings (${receipt.findingCount}, ${receipt.blockingCount} blocking):`);
    for (const finding of receipt.findings.slice(0, 12)) {
      const where = finding.file !== undefined && !finding.summary.includes(`${finding.file}:${finding.line ?? ""}`)
        ? ` (${finding.file}${finding.line !== undefined ? `:${finding.line}` : ""})`
        : "";
      lines.push(`    • [${finding.severity}] ${finding.summary}${where}`);
    }
    if (receipt.findings.length > 12) {
      lines.push(`    … ${receipt.findings.length - 12} more`);
    }
  } else {
    lines.push("  findings: none");
  }
  lines.push(
    receipt.artifact.stored
      ? `  artifact: stored ${receipt.artifact.kind ?? "code_review_receipt"} ${receipt.artifact.id ?? ""}`.trimEnd()
      : receipt.artifact.error !== undefined
        ? `  artifact: not stored (${receipt.artifact.error})`
        : "  artifact: not stored (no artifact store on this surface)"
  );
  lines.push("");
  return lines.join("\n");
}
import { textStart } from "../society/text-start.js";
