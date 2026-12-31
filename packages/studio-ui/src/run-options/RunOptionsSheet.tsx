// Run settings (UX spec §4.14, STUDIO-10X §6.4 "Run settings"; the composer's footer opens it): a small sheet with the
// settings for the next turns the page sends, and, where the page gives it, "Send without a conversation" (the API's
// stateless runs; verdict S1-r10 moved it here from the conversations list: calm rule 14). It takes focus, gives it
// back when closed, and changes nothing until Done. A caller whose role may not run this agent (the server's list for this
// caller, composer-refusal.ts) is shown the settings as they stand but cannot change them: every field is off (one disabled
// fieldset), Reset and Done are not offered, only Close is, and the reason, the run ability's one sentence from caller-may.ts, is the line under the
// title, so the sheet never looks like it would keep a setting for a turn this caller may not send.

import { useRef, useState, type ReactElement, type ReactNode } from "react";
import { useModalFocus } from "../app/useModalFocus.js";
import {
  afterSecondsProblem, DEFAULT_RUN_OPTIONS, DISCONNECT_CHOICES, DURABILITY_CHOICES, MULTITASK_CHOICES, parseAfterSeconds, REASONING_EFFORT_CHOICES, REASONING_EFFORT_HELP,
  REASONING_EFFORT_LABEL, THREAD_STATE_LABEL, THREAD_STATE_TITLE, type RunOptions
} from "./run-options.js";
import { ProjectPicker } from "../projects/ProjectPicker.js";
import { STATELESS_LABEL, STATELESS_TITLE } from "../input/stateless-words.js";
import { useComposerRefusal } from "../input/composer-refusal.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import "./run-options.css";

export interface RunOptionsSheetProps {
  readonly value: RunOptions;
  /** `stateless`: the switch's value at Done, when the sheet shows it. */
  readonly onDone: (next: RunOptions, stateless: boolean | undefined) => void;
  readonly close: () => void;
  /** Whether the next turns are sent without a conversation; the sheet shows its switch only when given. */
  readonly stateless?: boolean | undefined;
  readonly appendOnly?: boolean | undefined;
  /** Whether a turn can start from the conversation's saved state here; the sheet shows its checkbox only then. */
  readonly canSeed?: boolean | undefined;
  /** Whether the run's model takes a reasoning effort (run-options.ts sendsReasoningEffort); the sheet shows its choice only then. */
  readonly reasoning?: boolean | undefined;
  /** The model choice for the next run, where the page has one. */
  readonly model?: ReactNode;
  /** The page shows its own Project choice beside Run (the Graph view's composer): the sheet then offers none, so there is one. */
  readonly projectBeside?: boolean | undefined;
}

export function RunOptionsSheet({ value, onDone, close, stateless, appendOnly = false, canSeed, reasoning = false, model, projectBeside = false }: RunOptionsSheetProps): ReactElement {
  const [draft, setDraft] = useState<RunOptions>(value);
  const allowedDraft = appendOnly && draft.multitaskStrategy === "rollback" ? { ...draft, multitaskStrategy: "" as const } : draft;
  const [alone, setAlone] = useState(stateless === true);
  const [after, setAfter] = useState(String(value.afterSeconds));
  const [afterProblem, setAfterProblem] = useState<string | undefined>();
  const root = useRef<HTMLFormElement>(null);
  const refused = useComposerRefusal(false);
  // A field that is off takes no focus: a refused caller's focus is on Close, the one thing the sheet offers them. Focus
  // is placed once, when the sheet opens.
  const [initial] = useState(() => refused === null ? "select" : '[data-testid="run-options-close"]');
  useModalFocus(root, close, initial);
  const set = <K extends keyof RunOptions>(key: K, next: RunOptions[K]) => setDraft((current) => ({ ...current, [key]: next }));
  return (
    <div className="sheet-backdrop" onClick={close}>
      <form ref={root} className="sheet run-options" role="dialog" aria-modal="true" aria-labelledby="run-options-title" data-testid="run-options-sheet"
        {...(refused === null ? {} : { "aria-describedby": "run-options-refused" })} onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => { event.preventDefault(); if (refused !== null) { close(); return; } const wrong = afterSecondsProblem(after);
          if (wrong !== undefined) { setAfterProblem(wrong); root.current?.querySelector<HTMLElement>('[data-testid="option-after"]')?.focus(); return; } onDone({ ...allowedDraft, afterSeconds: parseAfterSeconds(after) }, stateless === undefined ? undefined : alone); }}>
        <h2 id="run-options-title" className="panel-title">Run settings</h2>
        <RefusedNote reason={refused} id="run-options-refused" className="refused-line" />
        <p className="quiet">For the next turns you send from this page.</p>
        {/* display: contents (run-options.css): the fieldset only turns every field off at once; the sheet's layout is its fields'. */}
        <fieldset className="run-options-fields" disabled={refused !== null} data-testid="run-options-fields"
          {...(refused === null ? {} : { "data-refused": "true" })}>
          <label className="run-option">
            <span>If this chat is busy</span>
            <select data-testid="option-multitask" value={allowedDraft.multitaskStrategy}
              onChange={(event) => set("multitaskStrategy", event.target.value as RunOptions["multitaskStrategy"])}>
              {MULTITASK_CHOICES.filter((item) => !appendOnly || item.value !== "rollback")
                .map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
          <label className="run-option">
            <span>If this page closes</span>
            <select data-testid="option-disconnect" value={draft.onDisconnect}
              onChange={(event) => set("onDisconnect", event.target.value as RunOptions["onDisconnect"])}>
              {DISCONNECT_CHOICES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
          <label className="run-option">
            <span>Start after (seconds)</span>
            <input data-testid="option-after" inputMode="numeric" value={after} onChange={(event) => { setAfter(event.target.value); setAfterProblem(undefined); }}
              {...(afterProblem === undefined ? {} : { "aria-invalid": true, "aria-describedby": "run-option-after-problem" })} />
          </label>
          {afterProblem !== undefined && <p id="run-option-after-problem" className="form-problem" role="alert" data-testid="option-after-problem">{afterProblem}</p>}
          <label className="run-option">
            <span>Keep each step</span>
            <select data-testid="option-durability" value={draft.durability}
              onChange={(event) => set("durability", event.target.value as RunOptions["durability"])}>
              {DURABILITY_CHOICES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
          {model}
          {reasoning && (
            <div className="run-option">
              <label htmlFor="run-option-reasoning-effort">{REASONING_EFFORT_LABEL}</label>
              <select id="run-option-reasoning-effort" data-testid="option-reasoning-effort" aria-describedby="run-option-reasoning-help" value={draft.reasoningEffort ?? ""}
                onChange={(event) => setDraft((current) => {
                  const { reasoningEffort: _dropped, ...rest } = current;
                  const next = event.target.value as RunOptions["reasoningEffort"] | "";
                  return next === "" || next === undefined ? rest : { ...rest, reasoningEffort: next };
                })}>
                {REASONING_EFFORT_CHOICES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
              <small id="run-option-reasoning-help" className="quiet run-option-help">{REASONING_EFFORT_HELP}</small>
            </div>
          )}
          {!projectBeside && <ProjectPicker value={draft.project ?? ""} onChange={(name) => set("project", name)} />}
          {stateless !== undefined && (
            <label className="run-option-check" title={STATELESS_TITLE}>
              <input type="checkbox" checked={alone} onChange={(event) => setAlone(event.target.checked)} data-testid="stateless-toggle" />
              {STATELESS_LABEL}
            </label>
          )}
          {canSeed === true && !alone && (
            <label className="run-option-check" title={THREAD_STATE_TITLE}>
              <input type="checkbox" checked={draft.fromThreadState === true} onChange={(event) => set("fromThreadState", event.target.checked)} data-testid="option-thread-state" />
              {THREAD_STATE_LABEL}
            </label>
          )}
        </fieldset>
        <div className="run-options-actions">
          {refused === null ? <>
            <button type="button" className="link-button" onClick={() => { setDraft(DEFAULT_RUN_OPTIONS); setAfter("0"); setAfterProblem(undefined); setAlone(false); }}>Reset</button>
            <button type="button" className="button" data-variant="secondary" onClick={close}>Cancel</button>
            <button type="submit" className="button" data-variant="secondary" data-testid="run-options-done">Done</button>
          </> : <button type="button" className="button" data-variant="secondary" data-testid="run-options-close" onClick={close}>Close</button>}
        </div>
      </form>
    </div>
  );
}

// Chat's bar imports the picker from its own small module (ReasoningEffortPicker.tsx), so this sheet can load as a chunk.
export { ReasoningEffortPicker, type ReasoningEffortPickerProps } from "./ReasoningEffortPicker.js";
