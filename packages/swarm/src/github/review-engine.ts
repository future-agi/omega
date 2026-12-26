/**
 * Full-checkout `AGENTS.md` Guided PR Review Engine with inline file/line severity
 * annotations and SHA-256 sealed Proof Cards.
 */

import { createHash, randomUUID } from "node:crypto";

export type ReviewSeverity = "error" | "warning" | "info";

export type ProofVerdict = "verified" | "abstain-accept" | "keep-trying" | "failed";

export interface AgentsMdRule {
  readonly id: string;
  readonly section: string;
  readonly text: string;
  readonly enforcement: "must" | "never" | "guideline";
  readonly forbiddenPath?: string;
  readonly forbiddenPattern?: string;
  readonly requireTestsForPrefix?: string;
}

export interface PrChangedFile {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: string;
  readonly content?: string;
}

export interface PrReviewRequest {
  readonly prNumber: number;
  readonly repo: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly authorId: string;
  readonly verifierId: string;
  readonly agentsMd?: string;
  readonly changedFiles: readonly PrChangedFile[];
  readonly maxChangedFiles?: number;
  readonly maxTotalLines?: number;
}

export interface PrReviewAnnotation {
  readonly file: string;
  readonly line: number;
  readonly severity: ReviewSeverity;
  readonly ruleId: string;
  readonly message: string;
  readonly suggestion?: string;
}

export interface PrProofCard {
  readonly reviewId: string;
  readonly prNumber: number;
  readonly repo: string;
  readonly headSha: string;
  readonly authorId: string;
  readonly verifierId: string;
  readonly blindVerified: boolean;
  readonly verdict: ProofVerdict;
  readonly autoMergeEligible: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly infoCount: number;
  readonly rulesEvaluated: number;
  readonly filesReviewed: number;
  readonly digestSha256: string;
  readonly createdAt: string;
}

export interface PrReviewResult {
  readonly proofCard: PrProofCard;
  readonly parsedRules: readonly AgentsMdRule[];
  readonly annotations: readonly PrReviewAnnotation[];
  readonly markdownSummary: string;
}

const DEFAULT_MAX_CHANGED_FILES = 60;
const DEFAULT_MAX_TOTAL_LINES = 4000;

const SECRET_SNIPPET_PATTERNS: readonly {
  readonly id: string;
  readonly label: string;
  readonly regex: RegExp;
}[] = Object.freeze([
  {
    id: "builtin-secret-private-key",
    label: "Embedded private key block",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  },
  {
    id: "builtin-secret-aws-key",
    label: "Hardcoded AWS access key prefix",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    id: "builtin-secret-gh-pat",
    label: "Hardcoded GitHub personal access token",
    regex: /\bgh[pousr]_[A-Za-z0-9]{24,}\b/,
  },
]);

const WEAK_ID_PATTERN =
  /\b(?:Date\.now\(\)\s*\+\s*Math\.random\(\)|Math\.random\(\)\.toString\(36\))/;

const CAPTURED_REGEXP_TEST = RegExp.prototype.test;

function matchPattern(pattern: RegExp, value: string): boolean {
  return Reflect.apply(CAPTURED_REGEXP_TEST, pattern, [value]) === true;
}

function ownField<T extends object, K extends keyof T>(obj: T, key: K): T[K] | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function stableDigest(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\u001f");
  }
  return hash.digest("hex");
}

function extractBacktickedToken(text: string): string | undefined {
  const start = text.indexOf("`");
  if (start === -1) return undefined;
  const end = text.indexOf("`", start + 1);
  if (end === -1 || end <= start + 1) return undefined;
  return text.slice(start + 1, end).trim();
}

function stripHeadingPrefix(line: string): string {
  let i = 0;
  while (i < line.length && line.charCodeAt(i) === 35) i += 1;
  return line.slice(i).trim();
}

function isSpaceOrTab(code: number): boolean {
  return code === 32 || code === 9;
}

function extractBulletText(line: string): string | undefined {
  if (line.length < 3) return undefined;
  let pos = 0;
  const first = line.charCodeAt(0);
  if (first === 45 || first === 42) {
    pos = 1;
  } else if (first >= 48 && first <= 57) {
    while (pos < line.length) {
      const code = line.charCodeAt(pos);
      if (code < 48 || code > 57) break;
      pos += 1;
    }
    if (pos >= line.length || line.charCodeAt(pos) !== 46) return undefined;
    pos += 1;
  } else {
    return undefined;
  }
  if (pos >= line.length || !isSpaceOrTab(line.charCodeAt(pos))) return undefined;
  while (pos < line.length && isSpaceOrTab(line.charCodeAt(pos))) pos += 1;
  if (
    pos + 3 < line.length &&
    line.charCodeAt(pos) === 91 &&
    (line.charCodeAt(pos + 1) === 32 ||
      line.charCodeAt(pos + 1) === 120 ||
      line.charCodeAt(pos + 1) === 88) &&
    line.charCodeAt(pos + 2) === 93 &&
    isSpaceOrTab(line.charCodeAt(pos + 3))
  ) {
    pos += 3;
    while (pos < line.length && isSpaceOrTab(line.charCodeAt(pos))) pos += 1;
  }
  const remainder = line.slice(pos).trim();
  return remainder.length > 0 ? remainder : undefined;
}

/** Parse bullet/checklist directives from an `AGENTS.md` (or `SWARM.md`) document into structured rules. */
export function parseAgentsMdRules(markdown: string): readonly AgentsMdRule[] {
  const lines = markdown.split(/\r?\n/);
  const rules: AgentsMdRule[] = [];
  let currentSection = "General";
  let ruleIndex = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("#")) {
      currentSection = stripHeadingPrefix(trimmed) || currentSection;
      continue;
    }

    const text = extractBulletText(trimmed);
    if (text === undefined) continue;

    ruleIndex += 1;
    const lower = text.toLowerCase();
    const enforcement: AgentsMdRule["enforcement"] =
      lower.includes("never") || lower.includes("forbid") || lower.includes("do not")
        ? "never"
        : lower.includes("must") || lower.includes("always") || lower.includes("require")
          ? "must"
          : "guideline";

    const backticked = extractBacktickedToken(text);
    const forbiddenPath =
      enforcement === "never" &&
      backticked !== undefined &&
      (lower.includes("touch") || lower.includes("edit") || lower.includes("modify")) &&
      (backticked.includes("/") || backticked.includes("."))
        ? backticked
        : undefined;

    const forbiddenPattern =
      enforcement === "never" &&
      backticked !== undefined &&
      forbiddenPath === undefined &&
      (lower.includes("use ") ||
        lower.includes("call ") ||
        lower.includes("contain") ||
        lower.includes("commit"))
        ? backticked
        : undefined;

    const requireTestsForPrefix =
      enforcement === "must" &&
      lower.includes("test") &&
      backticked !== undefined &&
      backticked.includes("/")
        ? backticked
        : undefined;

    rules.push({
      id: `agents-rule-${ruleIndex}`,
      section: currentSection,
      text,
      enforcement,
      ...(forbiddenPath !== undefined ? { forbiddenPath } : {}),
      ...(forbiddenPattern !== undefined ? { forbiddenPattern } : {}),
      ...(requireTestsForPrefix !== undefined ? { requireTestsForPrefix } : {}),
    });
  }

  return rules;
}

interface AddedLine {
  readonly lineNumber: number;
  readonly text: string;
}

function extractAddedLines(file: PrChangedFile): readonly AddedLine[] {
  const patch = ownField(file, "patch");
  if (patch !== undefined && patch.length > 0) {
    const added: AddedLine[] = [];
    let currentLine = 1;
    for (const line of patch.split(/\r?\n/)) {
      if (line.startsWith("@@")) {
        const hunk = /\+(\d+)/.exec(line);
        if (hunk !== null && hunk[1] !== undefined) {
          currentLine = Number.parseInt(hunk[1], 10);
        }
        continue;
      }
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) {
        added.push({ lineNumber: currentLine, text: line.slice(1) });
        currentLine += 1;
      } else if (!line.startsWith("-")) {
        currentLine += 1;
      }
    }
    return added;
  }

  const content = ownField(file, "content");
  if (content !== undefined && content.length > 0) {
    return content.split(/\r?\n/).map((text, index) => ({
      lineNumber: index + 1,
      text,
    }));
  }
  return [];
}

function isTestFilePath(filePath: string): boolean {
  return (
    filePath.includes(".test.") || filePath.includes(".spec.") || filePath.includes("/__tests__/")
  );
}

/**
 * Full-checkout `AGENTS.md` Guided PR Review Engine.
 * Enforces blind verifier separation (`authorId !== verifierId`), checks parsed `AGENTS.md`
 * rules + built-in safety invariants, and seals a SHA-256 Proof Card.
 */
export class SwarmPrReviewEngine {
  reviewPullRequest(request: PrReviewRequest): PrReviewResult {
    const reviewId = randomUUID();
    const agentsMd = ownField(request, "agentsMd") ?? "";
    const parsedRules = agentsMd.trim().length > 0 ? parseAgentsMdRules(agentsMd) : [];
    const maxChangedFiles = ownField(request, "maxChangedFiles") ?? DEFAULT_MAX_CHANGED_FILES;
    const maxTotalLines = ownField(request, "maxTotalLines") ?? DEFAULT_MAX_TOTAL_LINES;

    const annotations: PrReviewAnnotation[] = [];
    const blindVerified =
      request.authorId.trim().length > 0 &&
      request.verifierId.trim().length > 0 &&
      request.authorId !== request.verifierId;

    if (!blindVerified) {
      annotations.push({
        file: ".github",
        line: 1,
        severity: "error",
        ruleId: "builtin-blind-verifier",
        message: "Blind verification requires verifierId to differ from authorId.",
        suggestion: "Assign an independent verifier agent that did not author the patch.",
      });
    }

    const totalLines = request.changedFiles.reduce(
      (sum, file) => sum + file.additions + file.deletions,
      0,
    );
    if (request.changedFiles.length > maxChangedFiles) {
      annotations.push({
        file: request.changedFiles[0]?.path ?? ".",
        line: 1,
        severity: "warning",
        ruleId: "builtin-diff-file-limit",
        message: `PR modifies ${request.changedFiles.length} files (recommended max ${maxChangedFiles}).`,
        suggestion: "Split unrelated modules into smaller atomic PRs.",
      });
    }
    if (totalLines > maxTotalLines) {
      annotations.push({
        file: request.changedFiles[0]?.path ?? ".",
        line: 1,
        severity: "warning",
        ruleId: "builtin-diff-line-limit",
        message: `PR touches ${totalLines} lines (recommended max ${maxTotalLines}).`,
      });
    }

    const touchedTestFiles = request.changedFiles.some((file) => isTestFilePath(file.path));

    for (const file of request.changedFiles) {
      const addedLines = extractAddedLines(file);

      // Evaluate AGENTS.md forbidden path and forbidden pattern rules.
      for (const rule of parsedRules) {
        const forbiddenPath = ownField(rule, "forbiddenPath");
        if (
          forbiddenPath !== undefined &&
          (file.path === forbiddenPath || file.path.startsWith(`${forbiddenPath}/`))
        ) {
          annotations.push({
            file: file.path,
            line: 1,
            severity: "error",
            ruleId: rule.id,
            message: `AGENTS.md rule violated (${rule.section}): ${rule.text}`,
            suggestion: `Revert modifications to ${file.path}.`,
          });
        }

        const forbiddenPattern = ownField(rule, "forbiddenPattern");
        if (forbiddenPattern !== undefined && forbiddenPattern.length >= 3) {
          for (const added of addedLines) {
            if (added.text.includes(forbiddenPattern)) {
              annotations.push({
                file: file.path,
                line: added.lineNumber,
                severity: "error",
                ruleId: rule.id,
                message: `AGENTS.md forbids "${forbiddenPattern}" (${rule.section}): ${rule.text}`,
              });
            }
          }
        }

        const requireTestsForPrefix = ownField(rule, "requireTestsForPrefix");
        if (
          requireTestsForPrefix !== undefined &&
          file.path.startsWith(requireTestsForPrefix) &&
          !isTestFilePath(file.path) &&
          !touchedTestFiles
        ) {
          annotations.push({
            file: file.path,
            line: 1,
            severity: "warning",
            ruleId: rule.id,
            message: `Modified ${file.path} under ${requireTestsForPrefix} without companion test updates.`,
            suggestion: "Add or update unit tests covering the modified code path.",
          });
        }
      }

      // Built-in secret and weak-identifier static checks on added lines.
      for (const added of addedLines) {
        for (const check of SECRET_SNIPPET_PATTERNS) {
          if (matchPattern(check.regex, added.text)) {
            annotations.push({
              file: file.path,
              line: added.lineNumber,
              severity: "error",
              ruleId: check.id,
              message: `${check.label} detected in added diff line.`,
              suggestion: "Remove secret literal and load via environment or secret store.",
            });
          }
        }

        if (!isTestFilePath(file.path) && matchPattern(WEAK_ID_PATTERN, added.text)) {
          annotations.push({
            file: file.path,
            line: added.lineNumber,
            severity: "error",
            ruleId: "builtin-weak-identifier",
            message: "Weak identifier built from Date.now()/Math.random() detected.",
            suggestion: "Use crypto.randomUUID() for collision-resistant identifiers.",
          });
        }
      }
    }

    const errorCount = annotations.filter((item) => item.severity === "error").length;
    const warningCount = annotations.filter((item) => item.severity === "warning").length;
    const infoCount = annotations.filter((item) => item.severity === "info").length;

    const verdict: ProofVerdict =
      !blindVerified || errorCount > 0 ? "failed" : warningCount > 0 ? "keep-trying" : "verified";

    const autoMergeEligible = blindVerified && verdict === "verified";
    const createdAt = new Date().toISOString();

    const digestSha256 = stableDigest([
      reviewId,
      request.repo,
      String(request.prNumber),
      request.headSha,
      request.authorId,
      request.verifierId,
      verdict,
      String(errorCount),
      String(warningCount),
      String(parsedRules.length),
      ...annotations.map(
        (item) => `${item.file}:${item.line}:${item.severity}:${item.ruleId}:${item.message}`,
      ),
    ]);

    const proofCard: PrProofCard = {
      reviewId,
      prNumber: request.prNumber,
      repo: request.repo,
      headSha: request.headSha,
      authorId: request.authorId,
      verifierId: request.verifierId,
      blindVerified,
      verdict,
      autoMergeEligible,
      errorCount,
      warningCount,
      infoCount,
      rulesEvaluated: parsedRules.length + SECRET_SNIPPET_PATTERNS.length + 2,
      filesReviewed: request.changedFiles.length,
      digestSha256,
      createdAt,
    };

    const markdownSummary = formatProofCardMarkdown(proofCard, annotations);

    return {
      proofCard,
      parsedRules,
      annotations,
      markdownSummary,
    };
  }
}

/** Render a Proof Card + inline findings as a crisp GitHub PR review comment in Markdown. */
export function formatProofCardMarkdown(
  proofCard: PrProofCard,
  annotations: readonly PrReviewAnnotation[],
): string {
  const lines = [
    `### Omega Swarm Proof Card — PR #${proofCard.prNumber} (\`${proofCard.headSha.slice(0, 12)}\`)`,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Verdict | \`${proofCard.verdict}\` |`,
    `| Blind Verifier | ${proofCard.blindVerified ? `PASS (\`${proofCard.verifierId}\` != \`${proofCard.authorId}\`)` : "FAIL"} |`,
    `| Auto-Merge Eligible | ${proofCard.autoMergeEligible ? "Yes" : "No"} |`,
    `| Findings | ${proofCard.errorCount} error(s), ${proofCard.warningCount} warning(s), ${proofCard.infoCount} info |`,
    `| Coverage | ${proofCard.filesReviewed} file(s), ${proofCard.rulesEvaluated} rule(s) |`,
    `| Proof Digest (SHA-256) | \`${proofCard.digestSha256}\` |`,
  ];

  if (annotations.length > 0) {
    lines.push("", "#### Inline Findings", "");
    for (const item of annotations) {
      const suggestion = ownField(item, "suggestion");
      lines.push(
        `- **[${item.severity.toUpperCase()}]** \`${item.file}:${item.line}\` (\`${item.ruleId}\`): ${item.message}${suggestion !== undefined ? ` — *${suggestion}*` : ""}`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
