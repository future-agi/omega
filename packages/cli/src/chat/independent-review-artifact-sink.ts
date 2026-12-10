import {
  createDelegatedWorkSession,
  createOmegaCodeReviewReceipt,
  type OmegaDelegatedWorkArtifactStore
} from "@omega/core";
import type {
  IndependentReviewArtifactRef,
  IndependentReviewArtifactSink,
  IndependentReviewVerdictArtifact
} from "./independent-review.js";

export interface DelegatedWorkArtifactSinkOptions {
  readonly sessionId?: string;
  readonly reviewerId?: string;
  readonly source?: string;
}

/**
 * Bind the independent-review verdict to the delegated-work artifact store as a `code_review_receipt`
 * — an existing, self-describing artifact kind. The pass/fail verdict maps to approved /
 * changes_requested; the sha-256 diff hash and the fresh-context attestation ride in the artifact
 * metadata so the stored receipt stands on its own. Injectable with any store (an in-memory store in
 * tests, the on-disk delegated-work store when wired live), so it never touches the network.
 */
export function createDelegatedWorkArtifactSink(
  store: OmegaDelegatedWorkArtifactStore,
  options: DelegatedWorkArtifactSinkOptions = {}
): IndependentReviewArtifactSink {
  return {
    async store(verdict: IndependentReviewVerdictArtifact): Promise<IndependentReviewArtifactRef> {
      const reviewerId = options.reviewerId ?? "agent:independent-reviewer";
      const reviewer = { id: reviewerId, kind: "subagent" as const, name: verdict.reviewer.label };
      const session = createDelegatedWorkSession({
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        objective: `Independent review of ${verdict.scope} diff ${verdict.diffHash.slice(0, 12)}`,
        worker: { id: "agent:author-turn", kind: "subagent" },
        reviewer
      });
      const receipt = createOmegaCodeReviewReceipt({
        session,
        reviewer,
        status: verdict.passed ? "approved" : "changes_requested",
        findings: verdict.findings.map((finding) => ({
          severity: finding.severity,
          summary: finding.summary,
          ...(finding.file !== undefined ? { file: finding.file } : {}),
          ...(finding.line !== undefined ? { line: finding.line } : {})
        })),
        summary: verdict.summary,
        metadata: {
          independentReview: true,
          freshContext: verdict.reviewer.freshContext,
          diffHash: verdict.diffHash,
          diffHashAlgorithm: "sha256",
          scope: verdict.scope,
          verdict: verdict.verdict,
          ...(verdict.reviewer.model !== undefined ? { reviewerModel: verdict.reviewer.model } : {})
        }
      });
      const record = await store.save({
        artifact: receipt,
        source: options.source ?? "independent-review",
        tags: ["review", "independent", verdict.passed ? "pass" : "fail"],
        createdAt: verdict.reviewedAt
      });
      return {
        id: record.id,
        artifactId: record.artifactId,
        kind: record.kind,
        ref: `omega://delegated-work-artifact-records/${record.id}`
      };
    }
  };
}
