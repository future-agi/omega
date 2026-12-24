import { statSync } from "node:fs";
import path from "node:path";
import type { ToolResult } from "@omega/core";
import { ownField } from "../own-fields.js";
import { extractChangedFilesFromToolResults, MUTATING_TOOL_NAMES } from "./verify-tree.js";

/** A file's change time can be a clock tick behind `Date.now()`. */
const CLOCK_TICK_MS = 100;

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

/**
 * The workspace-relative files that this turn's tools wrote, for text that shows them as done.
 *
 * A file tool says itself whether it wrote. Any other tool only names files: a command that ended well may have
 * skipped its write, and one that failed or timed out may have written before that. So for those the file must have
 * changed since `turnStartedAtMs`, and the exit code decides nothing.
 */
export function writtenFilesFromToolResults(
  toolResults: readonly ToolResult[] | undefined,
  workspaceRoot: string,
  turnStartedAtMs: number,
): string[] {
  const written = new Set<string>();
  for (const result of toolResults ?? []) {
    if (!MUTATING_TOOL_NAMES.has(result.name)) {
      for (const file of extractChangedFilesFromToolResults([result], workspaceRoot)) {
        if (changedSince(path.resolve(workspaceRoot, file), turnStartedAtMs)) written.add(file);
      }
      continue;
    }
    const content = fields(result.content);
    // A failed patch, or an edit whose saved text is not the intended one, stays out: it did not end as written.
    if (content === undefined || ownField(content, "unchanged") === true) continue;
    if (ownField(content, "ok") === false && ownField(content, "editApplied") !== true) continue;
    // A patch over several files names them in `committed`.
    const committed = ownField(content, "committed");
    const named: ToolResult = Array.isArray(committed)
      ? { ...result, content: { changedFiles: committed } }
      : result;
    for (const file of extractChangedFilesFromToolResults([named], workspaceRoot))
      written.add(file);
  }
  return [...written].sort();
}

function changedSince(file: string, sinceMs: number): boolean {
  try {
    return statSync(file).ctimeMs >= sinceMs - CLOCK_TICK_MS;
  } catch {
    return false;
  }
}
