import { StudioProtocolError } from "./errors.js";
import { isJsonObject } from "./json.js";

/**
 * Why one run's candidate was promoted or rejected against another's (`GET /studio/v1/verdicts/{verdictId}`): the two runs, the
 * scores, the bar, and what the promotion decision came to. `verdictId` is the `PromotionDecision.id`, which the candidate's run
 * record names as `promotionDecisionId`.
 */
export interface StudioVerdict {
  readonly verdictId: string;
  readonly candidateRunId: string;
  readonly baselineRunId: string;
  /** What the scores measure, when it was recorded. */
  readonly metric?: string;
  readonly candidateScore: number;
  readonly baselineScore: number;
  /** The score the candidate had to reach. */
  readonly bar: number;
  readonly decision: "promoted" | "rejected";
  /** The decision's reason, in short. */
  readonly reason: string;
}

const FIELDS: readonly string[] = [
  "verdictId",
  "candidateRunId",
  "baselineRunId",
  "metric",
  "candidateScore",
  "baselineScore",
  "bar",
  "decision",
  "reason",
];

/** Checks a verdict from a server reply or a store: own fields only, and no other field. */
export function parseStudioVerdict(value: unknown): StudioVerdict {
  const invalid = (field: string) =>
    new StudioProtocolError("invalid_request", `The verdict's ${field} is not valid`, 400, {
      field,
    });
  if (!isJsonObject(value)) throw invalid("body");
  const own = (field: string): unknown => (Object.hasOwn(value, field) ? value[field] : undefined);
  const unknown = Object.keys(value).find((field) => !FIELDS.includes(field));
  if (unknown !== undefined) throw invalid(unknown);
  const text = (field: string): string => {
    const item = own(field);
    if (typeof item !== "string" || item === "") throw invalid(field);
    return item;
  };
  const score = (field: string): number => {
    const item = own(field);
    if (typeof item !== "number" || !Number.isFinite(item)) throw invalid(field);
    return item;
  };
  const decision = own("decision");
  if (decision !== "promoted" && decision !== "rejected") throw invalid("decision");
  return {
    verdictId: text("verdictId"),
    candidateRunId: text("candidateRunId"),
    baselineRunId: text("baselineRunId"),
    ...(own("metric") === undefined ? {} : { metric: text("metric") }),
    candidateScore: score("candidateScore"),
    baselineScore: score("baselineScore"),
    bar: score("bar"),
    decision,
    reason: text("reason"),
  };
}
