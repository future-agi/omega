// Answer all: every waiting question of one checkpoint, each with its own editable answer (the schema's form with Raw JSON
// one click away, or JSON alone), sent together as one resume. A row says what is wrong with its answer as it is edited, a
// refused send keeps every edit and puts the cursor in the first row that needs work. The Command editor (goto, update)
// is the single wait's own and appears only where that wait offers it.

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { draftValue, setDraft, type Draft } from "../input/form-value.js";
import { SchemaForm } from "../input/SchemaForm.js";
import type { Json } from "../state/json-patch.js";
import { answerFormOf, isLangGraphWait, rawAnswerPlaceholder } from "./answer-schema.js";
import { ANSWER_ALL_MAX, answerOf, entryOf, type AnswerEntry } from "./answer-all.js";
import { buildCommand, emptyCommandDraft, type CommandDraft, type LangGraphCommandInput } from "./command-input.js";
import { CommandEditor } from "./CommandEditor.js";
import { decisionName } from "./decision-words.js";
import { useLangGraphEntry, useStateNames } from "./langgraph-entry.js";
import type { WaitCommand } from "./DecisionForms.js";
import { useRefusedProps } from "./decision-refused.js";
import { ProblemList } from "../calls/useInputEditor.js";

export interface AnswerAllFormProps {
  readonly items: readonly StudioInterrupt[];
  readonly busy: boolean;
  /** Fields the server refused, by interrupt id and then by pointer. */
  readonly problems: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly command?: WaitCommand | undefined;
  readonly send: (answers: ReadonlyMap<string, Json>, command: LangGraphCommandInput | undefined) => void;
  readonly cancel: () => void;
}

export function AnswerAllForm({ items, busy, problems, command: commandRoute, send, cancel }: AnswerAllFormProps): ReactElement {
  const inEntry = useLangGraphEntry(), stateNames = useStateNames();
  const [entries, setEntries] = useState<ReadonlyMap<string, AnswerEntry>>(new Map());
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [command, setCommand] = useState<CommandDraft>(emptyCommandDraft);
  const [commandProblem, setCommandProblem] = useState<string | undefined>();
  const [refusals, setRefusals] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const entryFor = (item: StudioInterrupt) => entries.get(item.id) ?? entryOf(item, isLangGraphWait(item, inEntry));
  const rows = items.map((item) => ({ item, entry: entryFor(item), result: answerOf(item, entryFor(item), isLangGraphWait(item, inEntry)) }));
  const tooMany = items.length > ANSWER_ALL_MAX;
  useEffect(() => {
    if (refusals === 0) return;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [refusals]);
  const edit = (id: string, next: (entry: AnswerEntry) => AnswerEntry) => {
    const item = items.find((candidate) => candidate.id === id)!;
    setEntries((now) => new Map(now).set(id, next(now.get(id) ?? entryOf(item, isLangGraphWait(item, inEntry)))));
    setTouched((now) => new Set(now).add(id));
    setCommandProblem(undefined);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(new Set(items.map((item) => item.id)));
    if (tooMany || rows.some((row) => row.result.blocking)) { setRefusals((count) => count + 1); return; }
    let built: LangGraphCommandInput | undefined;
    if (commandRoute !== undefined) {
      const result = buildCommand(commandRoute.sendPairs ? command : { ...command, pairs: false, goto: command.goto.map((entry) => ({ ...entry, send: false })) }, commandRoute.nodes, stateNames);
      if (!result.ok) { setCommandProblem(result.problem); return; }
      built = result.command;
    }
    send(new Map(rows.map((row) => [row.item.id, row.result.value as Json] as const)), built);
  };
  const shownFor = useMemo(() => (id: string, local: ReadonlyMap<string, string>, shown: boolean) => {
    const server = problems.get(id);
    return server !== undefined && server.size > 0 ? server : shown ? local : new Map<string, string>();
  }, [problems]);
  const invalid = rows.filter((row) => row.result.blocking).length;
  return (
    <form ref={formRef} className="decision-form answer-all" data-testid="answer-all-form" aria-label={`Answer all ${items.length} questions`} onSubmit={submit}>
      <p className="muted" data-testid="answer-all-count" role="status">
        {tooMany ? `One resume answers at most ${ANSWER_ALL_MAX} questions; this run waits on ${items.length}.`
          : touched.size > 0 && invalid > 0 ? `${invalid} of ${items.length} answers need work before they can be sent.` : `${items.length} questions wait at this checkpoint. They are answered together.`}
      </p>
      {rows.map(({ item, entry, result }) => {
        const form = answerFormOf(item);
        const field = form?.ok === true ? form.field : undefined;
        const shown = shownFor(item.id, result.problems, touched.has(item.id));
        const id = `answer-all-${item.id}`;
        return (
          <fieldset key={item.id} className="answer-all-row" data-testid="answer-all-row" data-interrupt-id={item.id}>
            <legend>{decisionName(item)}</legend>
            {item.input !== null && <pre className="decision-value json-field" data-testid="answer-all-asked">{JSON.stringify(item.input, null, 2)}</pre>}
            {field !== undefined && (
              <button type="button" className="link-button" data-testid={`answer-all-mode:${item.id}`}
                onClick={() => edit(item.id, (now) => ({ ...now, mode: now.mode === "form" ? "raw" : "form",
                  text: now.mode === "form" ? JSON.stringify(draftValue(field, now.draft), null, 2) : now.text }))}>
                {entry.mode === "form" ? "Raw JSON" : "Form"}
              </button>
            )}
            {entry.mode === "form" && field !== undefined
              ? <SchemaForm field={field} draft={entry.draft} problems={shown} readOnly={busy}
                onChange={(path, next) => edit(item.id, (now) => ({ ...now, draft: setDraft(now.draft as Draft, path, next) }))} />
              : (
                <>
                  <label htmlFor={id} className="field-label">{isLangGraphWait(item, inEntry) ? "Answer" : "Answer (JSON)"}</label>
                  <textarea id={id} className="decision-raw json-field" rows={4} value={entry.text} data-testid={`answer-all-raw:${item.id}`} {...(isLangGraphWait(item, inEntry) ? { placeholder: rawAnswerPlaceholder } : {})}
                    aria-invalid={shown.size > 0} {...(shown.size > 0 ? { "aria-describedby": `${id}-problem` } : {})}
                    onChange={(event) => edit(item.id, (now) => ({ ...now, text: event.target.value }))} />
                </>
              )}
            {shown.size > 0 && (entry.mode === "raw" || field === undefined
              ? <ProblemList id={`${id}-problem`} problems={shown} data-testid="answer-all-problems" />
              : shown.get("") !== undefined && <p id={`${id}-problem`} className="form-problem" role="alert" data-testid="answer-all-problems">{shown.get("")}</p>)}
          </fieldset>
        );
      })}
      {commandRoute !== undefined && (
        <CommandEditor id="command-answer-all" nodes={commandRoute.nodes} sendPairs={commandRoute.sendPairs} draft={command}
          onChange={(next) => { setCommand(next); setCommandProblem(undefined); }} />
      )}
      {commandProblem !== undefined && <p className="form-problem" role="alert" data-testid="command-problem">{commandProblem}</p>}
      <div className="decision-actions">
        <button type="submit" className="button" data-variant="primary" data-testid="answer-all-send" aria-busy={busy} {...useRefusedProps()}>Resume all {items.length}</button>
        <button type="button" className="button" data-variant="secondary" data-testid="answer-all-cancel" onClick={cancel}>Answer one by one</button>
      </div>
    </form>
  );
}
