// The change about to be saved, as a diff of the whole file (one concern): each changed line with its line number and
// three unchanged lines around it, removed lines marked − and added lines +, in words and colour (calm rule 7). The
// counts come from the same diff the server counts with (rule 16), so "+2 −1" here is "+2 −1" in its answer. A CRLF
// file's carriage returns are line endings, never shown as text.

import type { ReactElement } from "react";
import type { StudioLineDiff } from "@omega/studio-protocol/client";
import { changeWords } from "./code-edit.js";

export function DiffView({ diff, file }: { readonly diff: StudioLineDiff; readonly file: string }): ReactElement {
  return (
    <div className="code-diff" data-testid="code-diff" data-added={diff.added} data-removed={diff.removed}>
      <p className="code-diff-head" data-testid="code-diff-count">{file} · {changeWords(diff)} {diff.added + diff.removed === 1 ? "line" : "lines"}</p>
      {diff.hunks.map((hunk, at) => (
        <pre key={at} className="code-diff-hunk" aria-label={`Change ${at + 1} of ${diff.hunks.length}`}>
          {hunk.lines.map((line, index) => (
            <span key={index} className={`code-diff-line kind-${line.kind === "+" ? "added" : line.kind === "-" ? "removed" : "kept"}`} data-kind={line.kind}>
              <span className="code-diff-number" aria-hidden="true">{line.after ?? line.before}</span>
              <span className="code-diff-mark">{line.kind === "+" ? "+" : line.kind === "-" ? "−" : " "}</span>
              <span className="code-diff-text">{shown(line.text)}</span>
              {"\n"}
            </span>
          ))}
        </pre>
      ))}
    </div>
  );
}

/** A line as it reads: a CRLF file's lines end in a carriage return, which is its line ending, not its text. */
function shown(text: string): string {
  const line = text.endsWith("\r") ? text.slice(0, -1) : text;
  return line === "" ? " " : line;
}
