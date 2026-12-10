// Editing a node's own code on the page (STUDIO-10X beyond LangGraph: its code, not only its prompt): one concern,
// pure. The editor holds only the node's code (its range in the file), or the whole module when Studio could not find
// it; saving puts that text back into the file at the same place, with the file's own line endings (the server checks
// the file is still what was read).
// The words say where the code is in plain terms: what it is, its name in the file, the file and its lines.

import { spliceStudioSource, type StudioCheckpoint, type StudioNodeSource } from "@omega/studio-protocol/client";

export interface CodeRegion {
  /** What the editor holds. */
  readonly text: string;
  /** The file's line the editor's first line is. */
  readonly firstLine: number;
  /** Studio found the node's own code (else the editor holds the whole module). */
  readonly found: boolean;
}

export function codeRegion(source: StudioNodeSource): CodeRegion {
  if (source.range === null) return { text: source.content, firstLine: 1, found: false };
  return { text: source.content.slice(source.range.start, source.range.end), firstLine: source.range.startLine, found: true };
}

/**
 * The whole file with the editor's text in the node's place, written with the line endings of the code it replaces:
 * the editor (and the plain text area it falls back to) gives every line break as LF, so in a file written with CRLF
 * (Windows, or git's autocrlf) a one-line change stays one changed line, and the file keeps one kind of line ending.
 */
export function fileWithCode(source: StudioNodeSource, text: string): string {
  const region = codeRegion(source).text;
  const written = lineEnding(region.includes("\n") ? region : source.content) === "\r\n" ? text.replace(/\r?\n/g, "\r\n") : text;
  return source.range === null ? written : spliceStudioSource(source.content, source.range, written);
}

/** The line ending a text is written with: CRLF when most of its line breaks are, else LF. */
export function lineEnding(text: string): "\r\n" | "\n" {
  const breaks = text.split("\n").length - 1;
  const crlf = text.split("\r\n").length - 1;
  return breaks > 0 && crlf * 2 > breaks ? "\r\n" : "\n";
}

/** "tool checkOrder in entries/order-router.ts, lines 37 to 52" (or the module, when the node's code was not found). */
export function whereWords(source: StudioNodeSource): string {
  if (source.range === null) return `${source.file} (the whole file: Studio could not find this step's own code in it)`;
  const what = source.kind === "tool" ? "tool" : source.kind === "agent" ? "agent" : "step";
  const name = source.symbol === null ? what : `${what} ${source.symbol}`;
  const lines = source.range.startLine === source.range.endLine ? `line ${source.range.startLine}` : `lines ${source.range.startLine} to ${source.range.endLine}`;
  return `${name} in ${source.file}, ${lines}`;
}

/** "+2 −1" for a change of two added and one removed line (derived from the diff, calm rule 16). */
export function changeWords(changes: { readonly added: number; readonly removed: number }): string {
  return `+${changes.added} −${changes.removed}`;
}

/** The step "Rerun from this step" starts from: the last checkpoint about to run the node (its index), or -1. */
export function rerunIndexOf(steps: readonly StudioCheckpoint[], nodeId: string): number {
  for (let index = steps.length - 1; index >= 0; index -= 1) if (steps[index]!.nextNodeIds.includes(nodeId)) return index;
  return -1;
}
