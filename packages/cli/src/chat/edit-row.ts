/**
 * What the chat without the full screen says of an edit that Omega has just made. After a yes to all edits, or in auto-edit
 * mode, this row is the only place where a person sees what became of a file, so it has the lines and not a number of bytes.
 */
import type { ToolApprovalDecision, ToolApprovalRequest } from "@omega/core";
import { ownField, regExpTest } from "../own-fields.js";
import { partsOfDiff } from "./diff-lines.js";

/** So many changed lines stand there; `/diff` has all of them. */
const SHOWN_LINES = 6;

export interface EditRow {
  /** `changed cart.js, +2 -1` */
  readonly head: string;
  /** `- old` and `+ new`, the first ones in the order of the file. */
  readonly lines: readonly string[];
  /** So many changed lines do not stand there. */
  readonly more: number;
}

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? ownField(value, name) : undefined;

/**
 * `wasAsked`: the person has just said yes to exactly this change, so its lines stand above already. Undefined for a result
 * that is no edit, or one that did not go through.
 */
export function editRow(
  { name, content }: { readonly name: string; readonly content?: unknown },
  wasAsked: boolean,
): EditRow | undefined {
  if (name !== "file_write" && name !== "edit_file") return undefined;
  const path = field(content, "path");
  if (typeof path !== "string" || field(content, "ok") === false) return undefined;
  const diff = field(field(content, "evidence"), "diff");
  // The same text once more, bytes that are no text, or a file too long to be compared: the tool gives no lines then.
  if (typeof diff !== "string" || diff === "") return { head: `wrote ${path}`, lines: [], more: 0 };
  const rows = diff.split("\n");
  const parts = partsOfDiff(rows);
  const lines = rows.flatMap((row, at) =>
    parts[at] === "add" || parts[at] === "del" ? [`${row.slice(0, 1)} ${row.slice(1)}`] : [],
  );
  const added = lines.filter((line) => line.startsWith("+")).length;
  const isNew = rows.some((row, at) => parts[at] === "outside" && row === "--- /dev/null");
  const head = isNew
    ? `new file ${path}, +${added}`
    : `changed ${path}, +${added} -${lines.length - added}`;
  // A row for one line more would take as much room as that line.
  const shown = wasAsked ? 0 : lines.length === SHOWN_LINES + 1 ? lines.length : SHOWN_LINES;
  return {
    head,
    lines: lines.slice(0, shown),
    more: wasAsked ? 0 : Math.max(0, lines.length - shown),
  };
}

/** What approval-gate.ts says of an edit to which the person has just said yes, behind the name of the file. */
const SAID_YES = /(?: approved by the operator| \(operator-approved\))\.$/u;

/** The edits that a person was asked about, until their row has been written. */
export class AskedEdits {
  private readonly calls = new Set<string>();

  /** The gate as it is; what it asked about is known from then on. */
  heard<More extends readonly unknown[]>(
    approve: (request: ToolApprovalRequest, ...more: More) => Promise<ToolApprovalDecision>,
  ): (request: ToolApprovalRequest, ...more: More) => Promise<ToolApprovalDecision> {
    return async (request, ...more) => {
      const decision = await approve(request, ...more);
      if (decision.approved && regExpTest(SAID_YES, decision.reason ?? ""))
        this.calls.add(request.callId);
      return decision;
    };
  }

  /** Once: a call has one row. */
  take(callId: string): boolean {
    return this.calls.delete(callId);
  }
}
