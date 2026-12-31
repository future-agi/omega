// What a run of an imported thread was given and did (one concern, pure): both stand in its last saved point (`state.input`,
// `state.steps`), so the imported run keeps them as its own and Chat shows its turn. The file they come from is anybody's: a
// step is taken only when every field a step must have is right, with the fields named here and no others, and a list with one
// wrong step is left out whole, so the run is then read as one that carries no steps. Nothing here is said to a log.

import type { AgentWorkflowStepResult, JsonObject, JsonValue } from "@omega/core";
import { type StudioThreadImportRun, studioChatTurnOf } from "@omega/studio-protocol";

const KINDS: ReadonlySet<unknown> = new Set([
  "input",
  "agent",
  "tool",
  "decision",
  "wait",
  "approval",
  "output",
  "workflow",
  "map",
]);
/** A step that waits is none of these: nobody can answer it here. */
const STATUSES: ReadonlySet<unknown> = new Set(["succeeded", "failed", "skipped"]);
/** What a step may have beside that. The runs of a nested graph stay in the saved points. */
const MORE = ["output", "toolResult", "attempts", "cached", "error", "loopPasses"] as const;

const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: unknown, key: string): JsonValue | undefined =>
  object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const moment = (value: unknown): value is string =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));

function importedStep(value: JsonValue): AgentWorkflowStepResult | undefined {
  const field = (key: string) => own(value, key);
  const [nodeId, superstep, attempts, error] = ["nodeId", "superstep", "attempts", "error"].map(
    field,
  );
  const right =
    typeof nodeId === "string" &&
    nodeId !== "" &&
    KINDS.has(field("kind")) &&
    STATUSES.has(field("status")) &&
    Number.isInteger(superstep) &&
    (superstep as number) >= 0 &&
    moment(field("startedAt")) &&
    moment(field("endedAt")) &&
    (attempts === undefined || Number.isInteger(attempts)) &&
    (error === undefined || typeof error === "string") &&
    (field("toolResult") === undefined || object(field("toolResult"))) &&
    (field("loopPasses") === undefined || Array.isArray(field("loopPasses")));
  if (!right) return undefined;
  const kept = ["nodeId", "kind", "status", "superstep", "startedAt", "endedAt", ...MORE].flatMap(
    (key) => {
      const item = field(key);
      return item === undefined ? [] : [[key, item] as const];
    },
  );
  return {
    ...Object.fromEntries(kept),
    input: field("input") ?? null,
  } as unknown as AgentWorkflowStepResult;
}

/** The run's steps as its last saved point holds them; none when they are not all steps. */
export function importedSteps(run: StudioThreadImportRun): AgentWorkflowStepResult[] {
  const held = own(run.checkpoints.at(-1)?.state, "steps");
  if (!Array.isArray(held)) return [];
  const steps = held.map(importedStep);
  return steps.some((step) => step === undefined) ? [] : (steps as AgentWorkflowStepResult[]);
}

/**
 * What the run was given. A chat turn names the reply it followed by that run's id on the other server: `ids` gives the id it
 * has here, and a turn whose own is not in the file follows the run before it (`previous`), so that it stays in the chat.
 */
export function importedInput(
  run: StudioThreadImportRun,
  ids: ReadonlyMap<string, string>,
  previous: string | null,
): JsonValue {
  const given = own(run.checkpoints.at(-1)?.state, "input") ?? null;
  const turn = studioChatTurnOf(given);
  if (turn === undefined || !object(given)) return given;
  const { after } = turn.chat;
  return {
    ...given,
    chat: { turn: turn.chat.turn, after: after === null ? null : (ids.get(after) ?? previous) },
  };
}
