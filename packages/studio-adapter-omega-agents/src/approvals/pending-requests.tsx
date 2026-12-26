// What an Omega agent asks to do, for the person who decides it (one concern): each waiting call by its tool and file, the
// text it takes out and puts in line by line, every other argument, and the exact request behind one press. Read from the
// interrupt's input as `waitingApproval` (continuation.ts) writes it; an input of another shape is shown as it came.

import type { CSSProperties, ReactElement } from "react";
import { diffStudioSourceLines } from "@omega/studio-protocol/client";

type Arguments = Readonly<Record<string, unknown>>;

/** One waiting call, as the interrupt's input holds it. */
export interface PendingRequest {
  readonly callId: string;
  readonly toolName: string;
  readonly arguments: Arguments;
  readonly reason: string | undefined;
  readonly question: unknown;
}

const own = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key)
    ? (value as Arguments)[key]
    : undefined;

/** The waiting calls of an interrupt's input, or undefined when any part of it has another shape: nothing is left out then. */
export function pendingRequestsOf(input: unknown): readonly PendingRequest[] | undefined {
  const list = own(input, "requests");
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const requests: PendingRequest[] = [];
  for (const item of list as unknown[]) {
    const callId = own(item, "callId"),
      toolName = own(item, "toolName"),
      args = own(item, "arguments"),
      reason = own(item, "reason");
    if (
      typeof callId !== "string" ||
      typeof toolName !== "string" ||
      typeof args !== "object" ||
      args === null ||
      Array.isArray(args)
    )
      return undefined;
    requests.push({
      callId,
      toolName,
      arguments: args as Arguments,
      reason: typeof reason === "string" && reason !== "" ? reason : undefined,
      question: own(own(item, "ask"), "question"),
    });
  }
  return requests;
}

/**
 * Text as a person can judge it: a character that is not seen (a control, a direction mark, a line separator) is written out,
 * so that what is approved is what is read. A tab stays, and so does the carriage return of a line's own ending.
 */
export function seenText(line: string): string {
  return line
    .replace(/\r$/, "")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (mark) =>
      mark === "\t" ? mark : `\\u{${mark.codePointAt(0)!.toString(16)}}`,
    );
}

/** What a call does to a file, when it is one of the harness's own two file tools with the arguments they take. */
export type FileChange =
  | {
      readonly kind: "edit";
      readonly path: string;
      readonly before: string;
      readonly after: string;
    }
  | {
      readonly kind: "write";
      readonly path: string;
      readonly content: string;
      readonly append: boolean;
    };

/** The arguments the change itself shows; every other one is listed under it. */
const SHOWN: Readonly<Record<FileChange["kind"], readonly string[]>> = {
  edit: ["path", "oldText", "newText"],
  write: ["path", "content"],
};

export function fileChangeOf({
  toolName,
  arguments: args,
}: Pick<PendingRequest, "toolName" | "arguments">): FileChange | undefined {
  const path = own(args, "path");
  if (typeof path !== "string" || path === "") return undefined;
  if (toolName === "workspace_edit") {
    const before = own(args, "oldText"),
      after = own(args, "newText");
    return typeof before === "string" && typeof after === "string"
      ? { kind: "edit", path, before, after }
      : undefined;
  }
  const content = own(args, "content");
  // Base64 is no text to read: it is listed as the argument it is.
  if (
    toolName !== "file_write" ||
    typeof content !== "string" ||
    own(args, "encoding") === "base64"
  )
    return undefined;
  return { kind: "write", path, content, append: own(args, "mode") === "append" };
}

/** What a person has to know before approving that the shown text does not say. */
export function changeNote(change: FileChange): string | undefined {
  if (change.kind === "write") {
    return change.append
      ? "Adds this text at the end of the file."
      : "If the file is there already, this replaces all of it. The request does not hold the old text.";
  }
  const breaks = [change.before, change.after].map((text) => text.endsWith("\n"));
  return breaks[0] === breaks[1]
    ? undefined
    : `The new text ${breaks[1] === true ? "ends with a line break that the old one does not have" : "has no line break at its end; the old one has"}.`;
}

const TITLES = { edit: "Change", write: "Write", append: "Add to" } as const;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const BLOCK: CSSProperties = {
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  margin: "8px 0",
  padding: "8px 0",
  border: "1px solid var(--border)",
  borderRadius: 6,
  maxHeight: "60vh",
  overflow: "auto",
};
const LINE: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "20px minmax(0, 1fr)",
  padding: "0 8px",
};
const tint = (color: string): CSSProperties => ({
  background: `color-mix(in srgb, var(${color}) 12%, transparent)`,
});
const KINDS = {
  "+": { mark: "+", word: "added", style: tint("--success") },
  "-": { mark: "−", word: "removed", style: tint("--error") },
  " ": { mark: " ", word: "kept", style: {} },
} as const;

/** The lines a change takes out and puts in; every line of both texts is there. */
function ChangedLines({ change }: { readonly change: FileChange }): ReactElement {
  const diff = diffStudioSourceLines(
    change.kind === "edit" ? change.before : "",
    change.kind === "edit" ? change.after : change.content,
    Number.MAX_SAFE_INTEGER,
  );
  const lines = diff.hunks.flatMap((hunk) => hunk.lines);
  const counts = [
    plural(diff.added, "line") + " in",
    ...(change.kind === "edit" ? [plural(diff.removed, "line") + " out"] : []),
  ].join(", ");
  return (
    <>
      <p className="muted" data-testid="omega-agent-change-count">
        {counts}
      </p>
      {lines.length > 0 && (
        <pre
          tabIndex={0}
          role="group"
          aria-label={`Text of ${seenText(change.path)}`}
          style={BLOCK}
          data-testid="omega-agent-change"
        >
          {lines.map((line, at) => (
            <span
              key={at}
              data-kind={KINDS[line.kind].word}
              style={{ ...LINE, ...KINDS[line.kind].style }}
            >
              <span>{KINDS[line.kind].mark}</span>
              <span>
                {seenText(line.text) || " "}
                {"\n"}
              </span>
            </span>
          ))}
        </pre>
      )}
    </>
  );
}

function RequestView({
  request,
  place,
}: {
  readonly request: PendingRequest;
  readonly place: string | undefined;
}): ReactElement {
  const change = fileChangeOf(request);
  const note = change === undefined ? undefined : changeNote(change);
  const rest = Object.entries(request.arguments).filter(
    ([key]) => change === undefined || !SHOWN[change.kind].includes(key),
  );
  return (
    <article data-testid="omega-agent-request" data-tool={request.toolName}>
      <h3>
        {place}
        {change === undefined ? (
          <>
            Run <code>{seenText(request.toolName)}</code>
          </>
        ) : (
          <>
            {TITLES[change.kind === "write" && change.append ? "append" : change.kind]}{" "}
            <code>{seenText(change.path)}</code>
          </>
        )}
      </h3>
      {(change !== undefined || request.reason !== undefined) && (
        <p className="muted">
          {[
            ...(change === undefined ? [] : [`Tool: ${seenText(request.toolName)}`]),
            ...(request.reason === undefined ? [] : [seenText(request.reason)]),
          ].join(" · ")}
        </p>
      )}
      {typeof request.question === "string" && (
        <p>
          <strong>{seenText(request.question)}</strong>
        </p>
      )}
      {note !== undefined && <p data-testid="omega-agent-change-note">{note}</p>}
      {change !== undefined && <ChangedLines change={change} />}
      {rest.length > 0 && (
        <dl data-testid="omega-agent-arguments">
          {rest.map(([key, value]) => (
            <div key={key}>
              <dt>
                <code>{seenText(key)}</code>
              </dt>
              <dd style={{ margin: "0 0 8px" }}>
                <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>
                  {(typeof value === "string" ? value : JSON.stringify(value, null, 2))
                    .split("\n")
                    .map(seenText)
                    .join("\n")}
                </pre>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </article>
  );
}

/** What the decision under this does: the panel has a checkbox for each call when there is more than one (interrupts/DecisionForms.tsx). */
const decides = (count: number) =>
  count === 1
    ? "Approve runs this call once, exactly as it stands here. Reject denies it."
    : "Approve runs the calls that are checked, once, exactly as they stand here, and denies the others. Reject denies them all.";

/** The waiting calls of one interrupt, then the exact request as it was sent. */
export function PendingRequests({ input }: { readonly input: unknown }): ReactElement {
  const requests = pendingRequestsOf(input);
  const exact = (
    <pre
      style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
      data-testid="omega-agent-exact-request"
    >
      {JSON.stringify(input, null, 2)}
    </pre>
  );
  if (requests === undefined) return exact;
  return (
    <>
      <p>{decides(requests.length)}</p>
      {requests.map((request, at) => (
        <RequestView
          key={request.callId}
          request={request}
          place={requests.length === 1 ? undefined : `${at + 1} of ${requests.length}: `}
        />
      ))}
      <details>
        <summary>The exact request</summary>
        {exact}
      </details>
    </>
  );
}
