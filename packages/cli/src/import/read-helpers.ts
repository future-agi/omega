/**
 * LOCAL-AGENT IMPORT — shared read/normalize helpers for the per-agent readers.
 *
 * All reads go through the injected {@link ScanFs} port (read-only, never throws). These helpers keep
 * each reader small and single-concern: JSON parsing that tolerates junk, and instruction-file
 * normalization that mirrors `chat/project-instructions.ts` (normalized newlines, trimmed, non-empty).
 */
import path from "node:path";
import type { ScanFs } from "./scan-fs.js";
import type { ImportedInstruction } from "./types.js";

/** Parse a JSON file through the port, returning undefined on missing/invalid JSON. */
export function readJsonFile(fs: ScanFs, filePath: string): unknown {
  const raw = fs.readFile(filePath);
  if (raw === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Trim + normalize newlines; mirrors project-instructions.ts so imported blocks read identically. */
export function normalizeInstructionText(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
}

/**
 * Read one instruction file into a normalized `ImportedInstruction`, or undefined when missing/empty.
 * `sourcePath` is the label recorded for the reversible block (kept relative to the config home when
 * possible so a receipt reads cleanly).
 */
export function readInstructionFile(
  fs: ScanFs,
  absPath: string,
  sourcePath: string
): ImportedInstruction | undefined {
  const raw = fs.readFile(absPath);
  if (raw === undefined) {
    return undefined;
  }
  const content = normalizeInstructionText(raw);
  if (content.length === 0) {
    return undefined;
  }
  return {
    name: sourcePath.replace(/[/\\]/g, "-"),
    sourcePath,
    content,
    chars: content.length
  };
}

/** Count `*.md` custom-subagent definition files in a directory (e.g. `~/.claude/agents`). */
export function countAgentDefinitionFiles(fs: ScanFs, dir: string): number {
  if (!fs.isDirectory(dir)) {
    return 0;
  }
  let count = 0;
  for (const name of fs.readDir(dir)) {
    if (name.toLowerCase().endsWith(".md") && fs.isFile(path.join(dir, name))) {
      count += 1;
    }
  }
  return count;
}
