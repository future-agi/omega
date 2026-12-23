/**
 * The fields that hold the store's own ids or the id of another record, by name, and what the personal-data checks do
 * with them. A program may use plain digits as an id, and an id Omega makes from a hash can hold a long run of digits by
 * chance, so a check that knows a card or phone number only by the shape of its digits would mask the id, and nothing is
 * found by a masked id. Those checks are left out for these fields alone. Keys, tokens, passwords and email addresses are
 * looked for in an id too, and a field named `id` in a person's own free data is not one of these fields.
 */
import type { GuardFinding } from "./types.js";

/** The names of fields that point to another record: in a learned lesson's metadata and in a memory tool's answer. */
export const RECORD_LINK_FIELDS: ReadonlySet<string> = new Set([
  "agentId",
  "agentIds",
  "archivedPlaybookIds",
  "caseId",
  "demotedPlaybookIds",
  "dreamId",
  "episodeId",
  "eventId",
  "eventIds",
  "issueId",
  "learningArchitectureId",
  "learningItemId",
  "personaId",
  "promotedPlaybookIds",
  "provenanceEpisodeIds",
  "recordId",
  "recordIds",
  "releaseId",
  "runId",
  "scenarioId",
  "sessionId",
  "sourceEvalRunId",
  "sourceRecordIds",
  "sourceRunId",
  "sourceRunIds",
  "sourceSimulationId",
  "sourceTraceId",
  "sourceTraceIds",
  "sourceWorkflowEvalRunId",
  "suiteId",
  "suiteRecordId",
  "traceId",
  "traceIds",
  "trendGroupId",
  "trendId",
  "turnId",
  "workflowId",
  "workflowIds",
  "workflowRunId",
]);

/** The detectors that know personal data only by the shape of its digits. */
const DIGIT_SHAPE_DETECTORS: ReadonlySet<string> = new Set([
  "pii.credit-card",
  "pii.phone",
  "pii.phone-e164",
]);

/** Whether a scan of an id found nothing but digits in the shape of a card or phone number, so the id stays as it is. */
export function onlyDigitShapes(findings: readonly GuardFinding[]): boolean {
  return (
    findings.length > 0 && findings.every((finding) => DIGIT_SHAPE_DETECTORS.has(finding.detector))
  );
}
