// A turn's answer, on screen with no click once the turn is done (STUDIO-10X §6.4 item 5, calm rules 1 and 12): the
// agent's name, then what it said, by the answer rules (render/answer-shape.ts): text as markdown with its other plain
// fields as a quiet list under it, or a key/value card, or JSON. Never the runtime's record. Values wrap; a long value
// folds behind "Show all", never cut with "…".
// The files an answer sends are rows under its text, from a separate chunk (render/AnswerFiles.tsx).

import { useState, type ReactElement } from "react";
import { lazyChunk } from "../app/lazy-chunk.js";
import { answerShape, fieldText, type AnswerField } from "../render/answer-shape.js";
import type { AnswerFilesProps } from "../render/AnswerFiles.js";
import { Markdown } from "../render/Markdown.js";

const AnswerFiles = lazyChunk<AnswerFilesProps>(() => import("../render/AnswerFiles.js").then((module) => module.AnswerFiles));

const FIELDS_SHOWN = 12;

/** `turn`: the output is a turn's answer, so each file it carries says the agent sent it in this turn. */
export function AnswerView({ agent, output, turn = false, channel = false }: { readonly agent: string; readonly output: unknown; readonly turn?: boolean; readonly channel?: boolean }): ReactElement | null {
  const shape = answerShape(output);
  if (shape.kind === "empty") return null;
  return (
    <section className="answer" data-testid="answer" data-shape={shape.kind}>
      <p className="answer-who">{agent}</p>
      <AnswerBody output={output} textTestId="answer-text" {...(turn ? { sentBy: agent, channel } : {})} />
    </section>
  );
}

/**
 * What an output says, by the answer rules, with no heading (the step view shows a step's output with it too). `whole`
 * shows every field with no Show all (the step view is where an output is read in full, calm rules 14 and 15).
 */
export function AnswerBody({ output, textTestId, whole = false, sentBy, channel }: {
  readonly output: unknown; readonly textTestId?: string | undefined; readonly whole?: boolean;
  /** The agent whose turn sent the output's files (a turn's answer); the step view names no sender. */
  readonly sentBy?: string | undefined;
  /** The turn came from a chat channel (its files can be held back from the chat). */
  readonly channel?: boolean | undefined;
}): ReactElement | null {
  const shape = answerShape(output);
  if (shape.kind === "empty") return null;
  return (
    <>
      {shape.kind === "text" && (shape.text !== "" || shape.files === undefined) && <Markdown text={shape.text} {...(textTestId === undefined ? {} : { testId: textTestId })} />}
      {shape.kind === "text" && shape.fields.length > 0 && <Fields fields={shape.fields} quiet whole={whole} />}
      {shape.kind === "text" && shape.files !== undefined && <AnswerFiles files={shape.files} sentBy={sentBy} channel={channel} />}
      {shape.kind === "fields" && <Fields fields={shape.fields} quiet={false} whole={whole} />}
      {shape.kind === "json" && <pre className="value answer-json">{fieldText(shape.value)}</pre>}
    </>
  );
}

function Fields({ fields, quiet, whole }: { readonly fields: readonly AnswerField[]; readonly quiet: boolean; readonly whole: boolean }): ReactElement {
  const [all, setAll] = useState(false);
  const shown = all || whole ? fields : fields.slice(0, FIELDS_SHOWN);
  return (
    <>
      <dl className={quiet ? "answer-fields answer-fields-quiet" : "answer-fields"} data-testid="answer-fields">
        {shown.map((field) => (
          <div key={field.key} className="answer-field">
            <dt>{field.key}</dt>
            <dd>{typeof field.value === "object" && field.value !== null ? <NestedValue value={field.value} /> : fieldText(field.value)}</dd>
          </div>
        ))}
      </dl>
      {!whole && fields.length > FIELDS_SHOWN && (
        <button type="button" className="text-button" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${fields.length}`}</button>
      )}
    </>
  );
}

/** A second level of an answer card: its own keys, values as compact text (wrapped). */
function NestedValue({ value }: { readonly value: object }): ReactElement {
  if (Array.isArray(value)) return <span className="answer-nested">{fieldText(value)}</span>;
  return (
    <span className="answer-nested">
      {Object.entries(value).map(([key, item], index) => (
        <span key={key}>{index > 0 ? " · " : ""}<span className="answer-nested-key">{key}</span> {fieldText(item)}</span>
      ))}
    </span>
  );
}
