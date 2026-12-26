/**
 * tool-diff-evidence — WHEN a tool card may present a diff as a file-change summary, and how a diff that
 * merely appears INSIDE command output is tinted instead.
 *
 * F28 — the card used to decide from the output's SHAPE alone: anything that looked like a unified diff
 * became an edit card ("N files changed · • Edited <file>"). Measured on gpt-6-luna in the real TUI, the
 * model ran `npm test && printf '\n--- final diff ---\n' && git diff HEAD` and the shell card read
 * "3 files changed +5 −1 · • Edited final diff --- +0 −0 · • Edited calc.js · • Edited calc.test.js":
 * the separator became a file, and a command that edited nothing was presented as the agent editing
 * three files. The codebase had already ruled on this for the first-touch hint (GATE-CT-013: "a diff in a
 * tool card is not evidence of a write"); the card now follows the same rule, keyed on the SAME list.
 *
 * Pure; no Ink.
 */

import { FILE_WRITING_TOOL_NAMES } from "../first-touch-hints.js";
import type { DiffLineKind } from "./markdown-format.js";

/**
 * The `/diff` slash card (live-controller `showDiff`): Omega's own `git diff` of the working tree, drawn
 * through the edit card on purpose (UI-G4). Its summary describes the working tree, which is exactly what
 * the operator asked to see.
 */
const WORKING_TREE_DIFF_CARD = "diff";

/** A delegated member's tool arrives lane-prefixed (`society:edit_file`); the lane is protocol, not the tool. */
const LANE_PREFIX = /^(?:society|elastic|reviewer):/u;

function toolKey(name: string): string {
  return name.trim().toLowerCase().replace(LANE_PREFIX, "");
}

/**
 * True when this card's tool WROTE files — the main agent's writer or a helper agent's (`society:edit_file`
 * arrives with the member's own `evidence.diff` as its output). This is what a session's "N files touched"
 * may count. The `/diff` card is not a writer: it shows the working tree, including changes made before the
 * session started.
 */
export function isFileWriterTool(name: string | undefined): boolean {
  return name !== undefined && FILE_WRITING_TOOL_NAMES.includes(toolKey(name));
}

/**
 * True when this tool's diff output IS a record of file changes — a writing tool's own `evidence.diff`,
 * or the `/diff` working-tree view — so the card may summarize it as "Edited / Added / Deleted" files.
 * Every other tool (a shell running `git diff`, a review quoting a patch) printed a diff; it did not make
 * one. An unlisted writer falls back to plain command output: the harmless direction.
 */
export function isFileChangeDiffTool(name: string | undefined): boolean {
  return isFileWriterTool(name) || isWorkingTreeDiffCard(name);
}

/** True for the card of the `/diff` command: an answer to the person, not a step of a reply. */
export function isWorkingTreeDiffCard(name: string | undefined): boolean {
  return name !== undefined && toolKey(name) === WORKING_TREE_DIFF_CARD;
}

/** A tint for one line of command output that sits inside a real diff. */
export type CommandDiffTint = Exclude<DiffLineKind, "file">;

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;

/** git's extended header lines — meta only between `diff --git` and the first hunk. */
const GIT_HEADER_PREFIXES = [
  "index ", "new file mode", "deleted file mode", "old mode", "new mode", "similarity index",
  "dissimilarity index", "rename from", "rename to", "copy from", "copy to", "Binary files", "GIT binary patch"
] as const;

/**
 * Per-line tints for command output that may CONTAIN a diff, or `undefined` for a line that is plain
 * output. Structural, never per-line guessing: a diff opens only at `diff --git` or at an adjacent
 * `--- old` / `+++ new` header PAIR, and a hunk body is exactly as long as its `@@ -a,b +c,d @@` counts
 * say. So a `--- final diff ---` separator, a `- done` bullet printed after the diff, and a lone `@@`
 * line all stay plain — and a removed `-- comment` line inside a hunk is a deletion, not a header.
 */
export function commandDiffTints(lines: readonly string[]): readonly (CommandDiffTint | undefined)[] {
  const tints: (CommandDiffTint | undefined)[] = lines.map(() => undefined);
  let oldLeft = 0;
  let newLeft = 0;
  let inDiff = false; // inside one file's diff: hunks may follow
  let inHeader = false; // between `diff --git` and the first hunk: git's extended headers may follow
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.replace(/\r$/u, "");
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+") && newLeft > 0) { tints[i] = "add"; newLeft -= 1; continue; }
      if (line.startsWith("-") && oldLeft > 0) { tints[i] = "del"; oldLeft -= 1; continue; }
      // git writes an empty context line as " "; a trailing-whitespace strip leaves "".
      if ((line.startsWith(" ") || line.length === 0) && oldLeft > 0 && newLeft > 0) {
        tints[i] = "context"; oldLeft -= 1; newLeft -= 1; continue;
      }
      if (line.startsWith("\\")) { tints[i] = "meta"; continue; }
      // The body broke off before its counts ran out: whatever this is, the diff is over.
      oldLeft = 0; newLeft = 0; inDiff = false; inHeader = false;
    }
    if (line.startsWith("diff --git ")) { tints[i] = "meta"; inDiff = true; inHeader = true; continue; }
    if (line.startsWith("--- ") && (lines[i + 1] ?? "").startsWith("+++ ")) {
      tints[i] = "header"; tints[i + 1] = "header"; i += 1; inDiff = true; inHeader = false; continue;
    }
    if (inDiff) {
      const hunk = HUNK_HEADER.exec(line);
      if (hunk !== null) {
        tints[i] = "hunk";
        oldLeft = hunk[1] === undefined ? 1 : Number.parseInt(hunk[1], 10);
        newLeft = hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10);
        inHeader = false;
        continue;
      }
      if (line.startsWith("\\ ")) { tints[i] = "meta"; continue; } // "\ No newline at end of file"
      if (inHeader && GIT_HEADER_PREFIXES.some((prefix) => line.startsWith(prefix))) { tints[i] = "meta"; continue; }
    }
    // Plain command output; a later header re-opens a diff.
    inDiff = false; inHeader = false;
  }
  return tints;
}
