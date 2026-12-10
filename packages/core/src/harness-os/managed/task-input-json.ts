/**
 * JSON-to-task-input helpers shared by managed-agent ingress paths.
 *
 * The service itself validates `ManagedTaskInput` at submit time. These helpers are for metadata-driven
 * callers (society work, schedules, channels) that receive JSON and must refuse malformed command plans
 * before fabricating a task.
 */

import type { JsonObject, JsonValue } from "../../types.js";
import type {
  CommandPlan,
  CommandPlanStep,
  ManagedChannelAgentGoalTaskInput,
  ManagedChannelTaskInput,
  ManagedTaskInput
} from "./types.js";

/** Parse a JSON value as a currently-supported managed task input. */
export function managedTaskInputFromJson(value: JsonValue | undefined): ManagedTaskInput | undefined {
  return commandPlanFromJson(value);
}

/** Parse the strict task-input union allowed in a managed-channel spec. */
export function managedChannelTaskInputFromJson(value: JsonValue | undefined): ManagedChannelTaskInput | undefined {
  return commandPlanFromJson(value) ?? managedChannelAgentGoalFromJson(value);
}

/** Parse an authored agent goal. Runtime-only context fields fail closed here. */
export function managedChannelAgentGoalFromJson(
  value: JsonValue | undefined
): ManagedChannelAgentGoalTaskInput | undefined {
  if (
    !isObject(value) ||
    !hasOnlyKeys(value, ["kind", "goal"]) ||
    value["kind"] !== "agent-goal" ||
    typeof value["goal"] !== "string" ||
    value["goal"].trim().length === 0
  ) {
    return undefined;
  }
  return { kind: "agent-goal", goal: value["goal"] };
}

/** Parse a JSON value as a `command-plan`. */
export function commandPlanFromJson(value: JsonValue | undefined): CommandPlan | undefined {
  if (
    !isObject(value) ||
    !hasOnlyKeys(value, ["kind", "steps"]) ||
    value["kind"] !== "command-plan" ||
    !Array.isArray(value["steps"])
  ) {
    return undefined;
  }
  const steps: CommandPlanStep[] = [];
  for (const stepValue of value["steps"]) {
    const step = commandPlanStepFromJson(stepValue);
    if (step === undefined) {
      return undefined;
    }
    steps.push(step);
  }
  return { kind: "command-plan", steps };
}

function commandPlanStepFromJson(value: JsonValue): CommandPlanStep | undefined {
  if (
    !isObject(value) ||
    !hasOnlyKeys(value, ["command", "args", "cwd", "env", "secretKeys", "expectArtifact", "risky", "costUsd", "tokens"])
  ) {
    return undefined;
  }
  const command = stringValue(value["command"]);
  if (command === undefined || command.trim().length === 0) {
    return undefined;
  }
  const args = optionalStringArray(value["args"]);
  const secretKeys = optionalStringArray(value["secretKeys"]);
  const env = optionalStringRecord(value["env"]);
  const cwd = stringValue(value["cwd"]);
  const expectArtifact = stringValue(value["expectArtifact"]);
  const costUsd = nonNegativeNumberValue(value["costUsd"]);
  const tokens = nonNegativeNumberValue(value["tokens"]);
  if (
    (value["args"] !== undefined && args === undefined) ||
    (value["secretKeys"] !== undefined && secretKeys === undefined) ||
    (value["env"] !== undefined && env === undefined) ||
    (value["cwd"] !== undefined && cwd === undefined) ||
    (value["expectArtifact"] !== undefined && expectArtifact === undefined) ||
    (value["risky"] !== undefined && typeof value["risky"] !== "boolean") ||
    (value["costUsd"] !== undefined && costUsd === undefined) ||
    (value["tokens"] !== undefined && tokens === undefined)
  ) {
    return undefined;
  }
  return {
    command,
    ...(args !== undefined ? { args } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(secretKeys !== undefined ? { secretKeys } : {}),
    ...(expectArtifact !== undefined ? { expectArtifact } : {}),
    ...(typeof value["risky"] === "boolean" ? { risky: value["risky"] } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(tokens !== undefined ? { tokens } : {})
  };
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function nonNegativeNumberValue(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function optionalStringArray(value: JsonValue | undefined): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    return undefined;
  }
  return value;
}

function optionalStringRecord(value: JsonValue | undefined): Readonly<Record<string, string>> | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      return undefined;
    }
    out[key] = entry;
  }
  return out;
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value: JsonObject, allowed: readonly string[]): boolean {
  const allowedKeys = new Set(allowed);
  return Object.keys(value).every((key) => allowedKeys.has(key));
}
