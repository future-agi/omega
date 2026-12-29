// What an Omega agent asks to do, for the person who decides it (one concern): each waiting call by its tool and file, the
// text it takes out and puts in line by line, every other argument with its type, and the exact request behind one press.
// These words are what a person says yes to, so they are the whole of it: nothing is cut, joined or left out without a word
// that says so (seen-text.tsx for what does not show). Read from the interrupt's input as `waitingApproval` (continuation.ts)
// writes it; an input of another shape is shown as it came.

import { useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { diffStudioSourceLines } from "@omega/studio-protocol/client";
import { JsonLine, Mark, Name, Seen, seenJson } from "./seen-text.js";

type Arguments = Readonly<Record<string, unknown>>;

/** One waiting call, as the interrupt's input holds it. */
export interface PendingRequest {
  readonly callId: string;
  readonly toolName: string;
  readonly arguments: Arguments;
  readonly reason: string | undefined;
  readonly question: string | undefined;
  /** What the answer to `question` may be (a JSON schema). */
  readonly answer: unknown;
  /** Every field of the call that has no place of its own here. */
  readonly more: Arguments;
}

const isObject = (value: unknown): value is Arguments =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: unknown, key: string): unknown =>
  isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;

/** The waiting calls of an interrupt's input, or undefined when any part of it has another shape: nothing is left out then. */
export function pendingRequestsOf(input: unknown): readonly PendingRequest[] | undefined {
  const list = own(input, "requests");
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const requests: PendingRequest[] = [];
  for (const item of list as unknown[]) {
    if (!isObject(item)) return undefined;
    const args = own(item, "arguments");
    const { callId, toolName, reason, ask, ...rest } = { ...item };
    const others = Object.fromEntries(
      Object.entries(rest).filter(([name]) => name !== "arguments"),
    );
    if (typeof callId !== "string" || typeof toolName !== "string" || !isObject(args))
      return undefined;
    const question = own(ask, "question");
    // An ask is a question with the answers it takes; one of another form is listed whole.
    const asks =
      typeof question === "string" &&
      isObject(ask) &&
      Object.keys(ask).every((key) => key === "question" || key === "schema");
    requests.push({
      callId,
      toolName,
      arguments: args,
      reason: typeof reason === "string" && reason !== "" ? reason : undefined,
      question: asks ? question : undefined,
      answer: asks ? own(ask, "schema") : undefined,
      more: {
        ...others,
        ...(ask === undefined || asks ? {} : { ask }),
        ...(reason === undefined || typeof reason === "string" ? {} : { reason }),
      },
    });
  }
  return requests;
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

/** The lines of a text; what ends each is not in it. */
export function linesOf(text: string): readonly string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const ends = (text: string) => text.endsWith("\n");

/** What a person has to know before approving that the shown lines do not say. */
export function changeNote(change: FileChange): string {
  if (change.kind === "write") {
    const { content, append } = change;
    return [
      append
        ? "Adds this text at the end of the file."
        : "If the file is there already, this replaces all of it. The request does not hold the old text.",
      content === ""
        ? `The text is empty: ${append ? "nothing is added" : "the file holds nothing then"}.`
        : `The text ${ends(content) ? "ends with a line break" : "does not end with a line break"}.`,
    ].join(" ");
  }
  const { before, after } = change;
  return [
    "Works only when the old text is in the file exactly once; otherwise nothing is changed.",
    before === after
      ? "The old and the new text are the same."
      : after === ""
        ? "The new text is empty: the old text is taken out."
        : ends(before) === ends(after)
          ? ends(after)
            ? "Both texts end with a line break."
            : "Neither text ends with a line break."
          : ends(after)
            ? "The new text ends with a line break that the old one does not have."
            : "The new text has no line break at its end; the old one has.",
    ...(/[\r\n]/.test(after) ? ["The new text gets the line breaks that the file has."] : []),
  ].join(" ");
}

export interface ChangedLine {
  readonly kind: "+" | "-" | " ";
  readonly text: string;
  /** The text ends here without a line break, and the other text does not. */
  readonly open: boolean;
}

/** The lines a change takes out and puts in; every line of both texts is there, and one that differs only in its end differs. */
export function changedLines(change: FileChange): {
  readonly lines: readonly ChangedLine[];
  readonly added: number;
  readonly removed: number;
} {
  const [before, after] =
    change.kind === "edit" ? [change.before, change.after] : ["", change.content];
  if (before === after)
    return {
      lines: linesOf(after).map((text) => ({ kind: " ", text, open: false })),
      added: 0,
      removed: 0,
    };
  const differ = change.kind === "edit" && after !== "" && ends(before) !== ends(after);
  // A character neither text holds stands for the missing end, so that the comparison sees it.
  let code = 0xe000;
  while ((before + after).includes(String.fromCharCode(code))) code += 1;
  const open = String.fromCharCode(code);
  const closed = (text: string) => (differ && !ends(text) ? text + open : text);
  const diff = diffStudioSourceLines(closed(before), closed(after), Number.MAX_SAFE_INTEGER);
  return {
    lines: diff.hunks.flatMap((hunk) =>
      hunk.lines.map(({ kind, text }) => {
        const cut = differ && text.endsWith(open);
        return { kind, text: cut ? text.slice(0, -1) : text, open: cut };
      }),
    ),
    added: diff.added,
    removed: diff.removed,
  };
}

const TITLES = { edit: "Change", write: "Write", append: "Add to" } as const;
const BOX: CSSProperties = {
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  margin: "4px 0 0",
  padding: "8px 0",
  border: "1px solid var(--border-strong)",
  borderRadius: 6,
};
const LINE: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "auto minmax(0, 1fr)",
  columnGap: 8,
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

/** From here a box is kept low, and says that it holds more than it shows. */
const LONG_LINES = 24;
const LONG_TEXT = 2000;

/** The box around a shown text: its edge says where the text ends. A long one scrolls, says so, and opens whole on a press. */
function TextBox({
  label,
  rows,
  size,
  testId,
  children,
}: {
  readonly label: string;
  readonly rows: number;
  readonly size: number;
  readonly testId: string;
  readonly children: ReactNode;
}): ReactElement {
  const [whole, setWhole] = useState(false);
  const long = rows > LONG_LINES || size > LONG_TEXT;
  const amount = rows > 1 ? plural(rows, "line") : plural(size, "character");
  return (
    <>
      {long && (
        <p style={{ margin: "4px 0" }} data-testid="omega-agent-long">
          {whole
            ? `All ${amount} are shown. `
            : `The box holds ${amount}. Scroll in it to see what does not fit. `}
          <button type="button" className="link-button" onClick={() => setWhole(!whole)}>
            {whole ? "Make the box smaller" : `Show all ${amount}`}
          </button>
        </p>
      )}
      <pre
        tabIndex={0}
        role="group"
        aria-label={label}
        style={{ ...BOX, ...(long && !whole ? { maxHeight: "24em", overflow: "auto" } : {}) }}
        data-testid={testId}
      >
        {children}
      </pre>
    </>
  );
}

function ChangeView({ change }: { readonly change: FileChange }): ReactElement {
  const { lines, added, removed } = changedLines(change);
  const counts = [
    `${plural(added, "line")} in`,
    ...(change.kind === "edit" ? [`${plural(removed, "line")} out`] : []),
  ].join(", ");
  return (
    <>
      <p className="muted" data-testid="omega-agent-change-count">
        {counts}
      </p>
      {lines.length > 0 && (
        <TextBox
          label={`Text of ${change.path}`}
          rows={lines.length}
          size={lines.reduce((sum, line) => sum + line.text.length, 0)}
          testId="omega-agent-change"
        >
          {lines.map((line, at) => (
            <span
              key={at}
              data-kind={KINDS[line.kind].word}
              style={{ ...LINE, ...KINDS[line.kind].style }}
            >
              <span>{KINDS[line.kind].mark}</span>
              <span>
                <Seen text={line.text} place="line" />
                {line.open && (
                  <Mark says="the text ends here without a line break">no line break</Mark>
                )}
                {"\n"}
              </span>
            </span>
          ))}
        </TextBox>
      )}
    </>
  );
}

/** What kind of value an argument has, in words, so that a text that spells a number or a list is not taken for one. */
export function valueWords(value: unknown): string {
  if (typeof value === "string") {
    if (value === "") return "empty text";
    if (!value.includes("\n")) return "text";
    return `text of ${plural(linesOf(value).length, "line")}, ${ends(value) ? "ends with a line break" : "does not end with a line break"}`;
  }
  if (value === null) return "no value";
  if (Array.isArray(value)) return value.length === 0 ? "empty list" : `list of ${value.length}`;
  return typeof value === "object"
    ? "object"
    : typeof value === "boolean"
      ? "yes or no"
      : typeof value;
}

function ValueView({ label, value }: { readonly label: string; readonly value: unknown }) {
  if (value === "") return null;
  const isText = typeof value === "string";
  const text = isText ? value : seenJson(value);
  const lines = isText ? linesOf(text) : text.split("\n");
  const numbered = isText && text.includes("\n");
  const gutter = numbered ? `${String(lines.length).length}ch` : "0";
  return (
    <TextBox label={label} rows={lines.length} size={text.length} testId="omega-agent-value">
      {lines.map((line, at) => (
        <span key={at} style={{ ...LINE, gridTemplateColumns: `${gutter} minmax(0, 1fr)` }}>
          {/* A number stands where a line of the text starts, so a long line that wraps is not read as two. */}
          <span
            className="muted"
            aria-hidden="true"
            style={{ userSelect: "none", textAlign: "right" }}
          >
            {numbered ? at + 1 : ""}
          </span>
          <span>
            {isText ? (
              <Seen text={line} place={numbered ? "line" : "name"} />
            ) : (
              <JsonLine>{line}</JsonLine>
            )}
            {"\n"}
          </span>
        </span>
      ))}
    </TextBox>
  );
}

function Values({ values, testId }: { readonly values: Arguments; readonly testId: string }) {
  const entries = Object.entries(values);
  if (entries.length === 0) return null;
  return (
    <dl data-testid={testId}>
      {entries.map(([key, value]) => (
        <div key={key} style={{ margin: "0 0 12px" }}>
          <dt>
            <Name>{key}</Name> <span className="muted">{valueWords(value)}</span>
          </dt>
          <dd style={{ margin: 0 }}>
            <ValueView label={key} value={value} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A call by what it does and to what: "Write out/a.txt", "Run send_mail". The words and the checkbox say it alike. */
function CallTitle({
  toolName,
  change,
}: {
  readonly toolName: string;
  readonly change: FileChange | undefined;
}): ReactElement {
  return (
    <>
      {change === undefined
        ? "Run "
        : `${TITLES[change.kind === "write" && change.append ? "append" : change.kind]} `}
      <Name>{change === undefined ? toolName : change.path}</Name>
    </>
  );
}

/** Which of several calls it is; none when it is the only one. */
const placeOf = (at: number, count: number) => (count === 1 ? "" : `${at + 1} of ${count}: `);

/** How much of its first argument a checkbox shows; the whole of it stands in the words above. */
const SHORT = 60;

/**
 * One call beside its checkbox: its number and title as in the words above, and the first argument of one that is no file
 * change, so that the box and the words are seen to be about the same call.
 */
export function CallLine({
  call,
  at,
  count,
}: {
  readonly call: { readonly toolName: string; readonly arguments: unknown };
  readonly at: number;
  readonly count: number;
}): ReactElement {
  const args = isObject(call.arguments) ? call.arguments : {};
  const change = fileChangeOf({ toolName: call.toolName, arguments: args });
  const [first] = Object.entries(args);
  const isText = typeof first?.[1] === "string";
  const text =
    first === undefined || change !== undefined
      ? ""
      : isText
        ? (first[1] as string)
        : seenJson(first[1]).replace(/\n */g, " ");
  const shown = Array.from(text).slice(0, SHORT).join("");
  return (
    <span data-testid="omega-agent-call-line">
      {placeOf(at, count)}
      <CallTitle toolName={call.toolName} change={change} />
      {change === undefined && first !== undefined && (
        <>
          {" "}
          <span className="muted">with</span> <Name>{first[0]}</Name>{" "}
          <span className="muted">{isText && text !== "" ? "text" : valueWords(first[1])}</span>{" "}
          {isText && text !== "" ? (
            <Name>{shown}</Name>
          ) : (
            text !== "" && (
              <code>
                <JsonLine>{shown}</JsonLine>
              </code>
            )
          )}
          {shown.length < text.length && (
            <Mark says="cut here; the whole of it stands above">…</Mark>
          )}
        </>
      )}
    </span>
  );
}

function RequestView({
  request,
  place,
}: {
  readonly request: PendingRequest;
  readonly place: string;
}): ReactElement {
  const change = fileChangeOf(request);
  const rest = Object.fromEntries(
    Object.entries(request.arguments).filter(
      ([key]) => change === undefined || !SHOWN[change.kind].includes(key),
    ),
  );
  return (
    <article data-testid="omega-agent-request" data-tool={request.toolName}>
      <h3>
        {place}
        <CallTitle toolName={request.toolName} change={change} />
      </h3>
      {(change !== undefined || request.reason !== undefined) && (
        <p className="muted">
          {change !== undefined && (
            <>
              Tool: <Name>{request.toolName}</Name>
            </>
          )}
          {change !== undefined && request.reason !== undefined && " · "}
          {request.reason !== undefined && <Seen text={request.reason} place="name" />}
        </p>
      )}
      {request.question !== undefined && (
        <div data-testid="omega-agent-question">
          <p style={{ margin: "8px 0 0" }}>It asks you:</p>
          <ValueView label="The question" value={request.question} />
          {request.answer !== undefined && (
            <>
              <p style={{ margin: "8px 0 0" }}>The answers it takes, as a JSON schema:</p>
              <ValueView label="The answers it takes" value={request.answer} />
            </>
          )}
        </div>
      )}
      {change !== undefined && (
        <>
          <p data-testid="omega-agent-change-note">{changeNote(change)}</p>
          <ChangeView change={change} />
        </>
      )}
      {change === undefined && Object.keys(rest).length === 0 && (
        <p className="muted">It has no arguments.</p>
      )}
      <Values values={rest} testId="omega-agent-arguments" />
      {Object.keys(request.more).length > 0 && (
        <>
          <p>The request says this as well:</p>
          <Values values={request.more} testId="omega-agent-more" />
        </>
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
      {seenJson(input)}
    </pre>
  );
  if (requests === undefined) return exact;
  return (
    <>
      <p>{decides(requests.length)}</p>
      {requests.map((request, at) => (
        <RequestView key={at} request={request} place={placeOf(at, requests.length)} />
      ))}
      <details>
        <summary>The exact request, with the ids of the session and its calls</summary>
        {exact}
      </details>
    </>
  );
}
