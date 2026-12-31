// The questions an Omega agent's request asks a person beside its calls (one concern, pure): `input.requests[].ask` holds the
// question and the schema of its answer. A call that asks is answered, never approved or denied: the agent takes no other
// decision for it. So an approval that asks takes `approve` with one answer per asking call, by call id, each checked here
// before anything of the run is claimed; the agent's own check comes later, when the run is taken already.

import type { AgentWorkflowRunInput, JsonObject, JsonValue } from "@omega/core";
import {
  StudioSchemaError,
  type StudioAnswerProblem,
  validateStudioJsonSchema,
} from "@omega/studio-protocol";

export interface CallQuestion {
  readonly callId: string;
  readonly schema: JsonObject;
}

const object = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value: JsonObject, key: string): JsonValue | undefined =>
  Object.hasOwn(value, key) ? value[key] : undefined;

function requestsOf(input: JsonValue): readonly JsonObject[] {
  const requests = object(input) ? own(input, "requests") : undefined;
  return Array.isArray(requests) && requests.every(object) ? requests : [];
}

/** The calls of a request that ask a person, with the schema of each answer. */
export function callQuestions(input: JsonValue): readonly CallQuestion[] {
  return requestsOf(input).flatMap((request) => {
    const callId = own(request, "callId");
    const ask = own(request, "ask");
    const schema = object(ask) ? own(ask, "schema") : undefined;
    return typeof callId === "string" && object(schema) ? [{ callId, schema }] : [];
  });
}

/** Where the answers miss a question, name one nobody asked, or break a schema; empty when every question is answered. */
export function callAnswerProblems(
  questions: readonly CallQuestion[],
  answers: JsonValue | undefined,
): StudioAnswerProblem[] {
  const sent = object(answers) ? answers : {};
  const unknown = Object.keys(sent).filter((id) => !questions.some((item) => item.callId === id));
  return [
    ...unknown.map((id) => ({ path: `$.${id}`, message: "answers no question of this request" })),
    ...questions.flatMap(({ callId, schema }) => {
      const at = `$.${callId}`;
      const answer = own(sent, callId);
      if (answer === undefined) return [{ path: at, message: "is missing: send an answer" }];
      try {
        return validateStudioJsonSchema(schema, answer).map((problem) => ({
          path: `${at}${problem.path.slice(1)}`,
          message: problem.message,
        }));
      } catch (error) {
        // The agent has a validator of its own: a schema this one does not read is left to it.
        if (error instanceof StudioSchemaError) return [];
        throw error;
      }
    }),
  ];
}

/** The run's input as it is stored: an answer goes to the agent only, and its decision says no more than that it was given. */
export function withoutCallAnswers(input: AgentWorkflowRunInput): AgentWorkflowRunInput {
  const metadata = input.metadata;
  const bag = metadata === undefined ? undefined : own(metadata, "workflowApprovals");
  if (metadata === undefined || !object(bag)) return input;
  if (!Object.values(bag).some((value) => object(value) && Object.hasOwn(value, "answers")))
    return input;
  const kept: JsonObject = Object.create(null);
  for (const [key, value] of Object.entries(bag)) {
    if (!object(value) || !Object.hasOwn(value, "answers")) kept[key] = value;
    else
      kept[key] = Object.fromEntries(Object.entries(value).filter(([name]) => name !== "answers"));
  }
  return { ...input, metadata: { ...metadata, workflowApprovals: kept } };
}
