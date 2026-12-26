// What an agent of another framework takes, where its schema says too little or asks for too much: one concern, pure.

import { isRecord } from "../util/shared-guards.js";
import type { InputSchema } from "./composer-shape.js";

const own = (entry: unknown, key: string): unknown =>
  isRecord(entry) && Object.hasOwn(entry, key) ? entry[key] : undefined;

/** Frameworks whose agents are given the text as it is, and whose adapters name no input schema (sdks/python/omega_bridge/adapters). */
const TEXT_AGENTS: readonly unknown[] = ["strands-agents", "google-adk", "claude-agent-sdk"];

/** Whether a message to this entry is its whole input, as for an Omega agent. */
export function isTextAgent(entry: unknown): boolean {
  return own(entry, "kind") === "bridge" && TEXT_AGENTS.includes(own(entry, "framework"));
}

/**
 * The input schema the page checks. A LangGraph graph may be started with any part of its state (the graph makes the rest),
 * but the schema of a TypedDict lists every field as required: the page would refuse what the graph takes. A state of one
 * field keeps it, since a run without it says nothing. The form still shows them all (Composer.tsx).
 */
export function checkedInput(entry: unknown, schema: InputSchema | null): InputSchema | null {
  if (schema === null || own(entry, "framework") !== "langgraph" || own(entry, "kind") !== "bridge")
    return schema;
  if (!isRecord(schema.properties) || Object.keys(schema.properties).length < 2) return schema;
  const { required: _all, ...rest } = schema;
  return rest;
}
