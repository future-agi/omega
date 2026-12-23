/**
 * The fields that hold the store's own ids or the id of another record, by name, and what the personal-data checks do
 * with them. A program may use plain digits as an id, and an id Omega makes from a hash can hold a long run of digits by
 * chance, so a check that knows a card or phone number only by the shape of its digits would mask the id, and nothing is
 * found by a masked id. Those checks are left out for these fields alone. Keys, tokens, passwords and email addresses are
 * looked for in an id too, and a field named `id` in a person's own free data is not one of these fields.
 */
import type { MemoryWriteGate } from "./gate.js";
import type { GuardFinding, GuardSpan, MemoryWriteCandidate } from "./types.js";

/** The names of fields that point to another record: in a lesson's metadata, a memory tool's answer and a trajectory episode. */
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
  "pcaeReceiptId",
  "pcaeReceiptIds",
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
  "trajectoryId",
  "trajectory_id",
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

/**
 * The findings of a text without those that are nothing but digits in the shape of a card or phone number inside an id.
 *
 * @param ids - Where the ids stand in the text, from first to last.
 */
export function withoutDigitShapesInIds(
  findings: readonly GuardFinding[],
  ids: readonly GuardSpan[],
): readonly GuardFinding[] {
  let next = 0;
  return [...findings]
    .sort((a, b) => (a.span?.start ?? 0) - (b.span?.start ?? 0))
    .filter(({ detector, span }) => {
      if (span === undefined || !DIGIT_SHAPE_DETECTORS.has(detector)) return true;
      while (next < ids.length && ids[next]!.end <= span.start) next += 1;
      const id = ids[next];
      return id === undefined || span.start < id.start || span.end > id.end;
    });
}

/**
 * Whether a scan of one field of a conversation fact found only the digits of an id in it: the `id` of a participant, and
 * in `subjectId` and `canonicalKey`, two lists written as JSON, the ids of the conversation, participant, session, turn
 * and record. The words of the fact that stand in the same list are scanned again without the ids.
 *
 * @param path - Where the text is, such as `metadata.fact.subjectId` or `metadata.fact.participants[0].id`.
 */
export function onlyFactIdDigits(
  gate: MemoryWriteGate,
  scope: MemoryWriteCandidate["scope"],
  path: string,
  text: string,
  findings: readonly GuardFinding[],
): boolean {
  if (!onlyDigitShapes(findings)) return false;
  if (path.startsWith("metadata.fact.participants")) return path.endsWith(".id");
  const words =
    path === "metadata.fact.subjectId"
      ? subjectWords(text)
      : path === "metadata.fact.canonicalKey"
        ? keyWords(text)
        : undefined;
  return (
    words !== undefined &&
    gate.screen({ scope, content: { text: JSON.stringify(words) } }).findings.length === 0
  );
}

/** The person's words in a fact's `subjectId`, `[conversation, kind, participant or words]`; `undefined` for another form. */
function subjectWords(text: unknown): readonly unknown[] | undefined {
  const list = jsonList(text);
  if (list?.length !== 3) return undefined;
  if (list[1] === "participant" || list[1] === "assistant") return [];
  return list[1] === "mention" ? [list[2]] : undefined;
}

/**
 * The words in a fact's `canonicalKey`: all of it but the ids in its subject and in the event it names. The version, status,
 * negation and kind are fixed words when Omega writes them, but a program can bring a key of its own.
 */
function keyWords(text: string): readonly unknown[] | undefined {
  const list = jsonList(text);
  const subject = subjectWords(list?.[1]);
  if (list?.length !== 8 || subject === undefined) return undefined;
  const event = jsonList(list[4]);
  // An event is `[session, turn]`, `[phrase, time, turn]` or `[session, [[record, start, end, quote], ...]]`.
  const words =
    event === undefined
      ? [list[4]]
      : Array.isArray(event[1])
        ? event[1].map((span: unknown) => (Array.isArray(span) ? span[3] : span))
        : event.length === 2
          ? []
          : event.slice(0, 2);
  return [list[0], ...subject, list[2], list[3], ...words, ...list.slice(5)];
}

/** The list a text holds as JSON, or `undefined`. */
function jsonList(text: unknown): readonly unknown[] | undefined {
  if (typeof text !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
