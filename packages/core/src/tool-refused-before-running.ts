import type { ToolResult } from "./types.js";

/** Errors of a call whose arguments were refused before the tool ran (`Invalid input for <tool>:`). A sandbox refusal is marked on the result instead (sandbox-refusal.ts). */
const REFUSED_BEFORE_RUNNING = /^Invalid input for [^\s:]+:/u;

/** A failed call the tool never ran: the refusal says nothing about whether the tool works. */
export function toolRefusedBeforeRunning(result: ToolResult): boolean {
  if (result.ok) return false;
  const error = typeof result.error === "string" ? result.error.trimStart() : "";
  return REFUSED_BEFORE_RUNNING.test(error);
}
