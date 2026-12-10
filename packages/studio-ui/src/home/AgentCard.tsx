// One agent on Home (STUDIO-10X §6.2, "Agent card"): its name (which opens its workspace, and reads as a link while
// pointed at with a mouse or focused from the keyboard), its kind, the purpose the project declares, up to three
// example chips, then an ask box for a text-shaped input ("Message <Name>…" on an agent that declares no input: what is
// typed starts its chat) or, for a form or JSON input the card has no field for, what it takes ("Input: <fields>", or
// where its JSON input is given) and Open, which opens the page that has the field; then a footer with its last run or
// "Never run". A card with an ask box also shows Open at the end of its footer, so the way into the workspace is in
// sight without taking the ask box's place (a form card's Open already does). Every look here is home.css's: no inline
// style, no hover state.
// The card is content, not a control (calm rule 14):
// it takes focus so ↑/↓ can move between cards, and Enter in it focuses its ask box. While the page cannot reach
// omega dev (`live` false) the card keeps its words and drops every action: no link, chip, ask box or Open, never
// a greyed one (STUDIO-10X §6.2 "Server stopped", calm rule 5).

import { forwardRef, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement, type RefObject } from "react";
import type { StudioEntry } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";
import { StatusMark } from "../run/StatusMark.js";
import { runStatusLook } from "../run/status.js";
import { useComposerRefusal } from "../input/composer-refusal.js";
import { exampleInput } from "../input/example-input.js";
import { textInput, type AgentInput } from "./agent-input.js";
import { relativeTime, type LastRun } from "./home-model.js";
import { EntryMetadata } from "./EntryMetadata.js";
import type { AskedLastRun } from "./asked-last-runs.js";

export const KIND_WORD: Readonly<Record<string, string>> = { workflow: "Workflow", team: "Team", agent: "Agent", tree: "Tree", society: "Society" };

export interface AgentCardProps {
  readonly entry: StudioEntry;
  readonly shape: AgentInput;
  readonly purpose: string | undefined;
  readonly examples: readonly string[];
  readonly last: LastRun | undefined;
  /** Its newest run another agent's ask started (asked-last-runs.ts): counted as a run when newer than `last`. */
  readonly asked?: AskedLastRun | undefined;
  readonly now: number;
  /** Sends what was asked (typed or an example) in a new conversation. */
  readonly onAsk: (input: unknown, asked: string) => void;
  /** Opens the agent's workspace (with its input form when it takes one): its name or Open. */
  readonly onOpen: () => void;
  /** A send from this card is on its way: the ask box waits. */
  readonly sending: boolean;
  /** The page can reach omega dev; when false the card shows no action at all. Defaults to true. */
  readonly live?: boolean;
  /**
   * Accepted from Home for its history and schema reads; the card says nothing new about them (Home shows a card once
   * its whole schema read settled, and a card's foot keeps its words).
   */
  readonly known?: boolean | undefined;
  readonly schemaState?: "loading" | "failed" | "ready" | undefined;
  readonly schemaProblem?: string | undefined;
  /** Home owns identity-bound drafts so text survives a card being replaced and remains available for review. */
  readonly draft?: { readonly text: string; readonly onChange: (text: string) => void } | undefined;
}

export const AgentCard = forwardRef<HTMLElement, AgentCardProps>(function AgentCard(props, ref): ReactElement {
  const { entry, shape, purpose, examples, now, onAsk, onOpen, sending, live = true } = props;
  const last: (LastRun & { readonly askedBy?: string }) | undefined =
    props.asked !== undefined && (props.last === undefined || Date.parse(props.asked.at) > Date.parse(props.last.at)) ? props.asked : props.last;
  const [localText, setLocalText] = useState("");
  const text = props.draft?.text ?? localText;
  const setText = props.draft?.onChange ?? setLocalText;
  // A send starts a conversation and runs it: a caller the server's list refuses either is not offered it. The ask box is read-only
  // (typing in it would send nothing), the ↵ and the chips are off in the refused look, and the reason is a line under the box.
  const refused = useComposerRefusal(true);
  const ask = (asked: string) => { if (live && refused === null && shape.kind === "text" && asked.trim() !== "" && !sending) onAsk(textInput(shape, asked.trim()), asked.trim()); };
  const field = useRef<HTMLInputElement>(null);
  // An empty ask box sends nothing: the arrow puts the cursor back in it (never a greyed button, calm rule 5).
  const submit = (event: FormEvent) => { event.preventDefault(); if (text.trim() === "") field.current?.focus(); else ask(text); };
  const onKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter") { event.preventDefault(); event.currentTarget.querySelector<HTMLElement>("[data-card-primary]")?.focus(); }
    const index = ["1", "2", "3"].indexOf(event.key);
    if (index >= 0 && examples[index] !== undefined) { event.preventDefault(); ask(examples[index]!); }
  };
  return (
    <article ref={ref} className="agent-card" tabIndex={-1} data-testid="agent-card" data-entry-id={entry.id} data-density="content"
      aria-label={entry.label} onKeyDown={onKey}>
      <div className="agent-card-head">
        {live ? (
          <button type="button" className="agent-name" onClick={onOpen} data-testid="entry-row" data-entry-id={entry.id} title={`Open ${entry.label}`}>
            {entry.label}
          </button>
        ) : <span className="agent-name">{entry.label}</span>}
        <span className="agent-kind">{KIND_WORD[entry.kind] ?? (entry.kind.length > 0 ? entry.kind[0]!.toUpperCase() + entry.kind.slice(1) : entry.kind)}</span>
      </div>
      {purpose !== undefined && <p className="agent-purpose" data-testid="agent-purpose">{purpose}</p>}
      <EntryMetadata metadata={entry} />
      {live && <CardActions {...props} text={text} setText={setText} ask={ask} field={field} submit={submit} refused={refused} />}
      <div className="agent-foot-row">
        <p className="agent-foot" data-testid="agent-foot">
          {last === undefined ? "Never run" : <>Last run {relativeTime(last.at, now)}{last.askedBy === undefined ? "" : ` · asked by ${last.askedBy}`} · <StatusMark look={runStatusLook(last.status)} compact /></>}
          {sending && <span className="agent-sending" role="status"> · Starting…</span>}
        </p>
        {/* Outside the ask box's form and never its Enter or first focus; it stays usable while a send is on its way. */}
        {live && shape.kind === "text" && (
          <button type="button" className="button" data-variant="secondary" data-testid="card-open" aria-label={`Open ${entry.label}`}
            onClick={onOpen}>
            Open <Icon name="arrow" size={14} />
          </button>
        )}
      </div>
    </article>
  );
});

/** The card's actions: example chips, then the ask box (text-shaped input) or "Input: …" and Open (a form or JSON input). */
function CardActions({ entry, shape, examples, onOpen, sending, text, setText, ask, field, submit, refused }: AgentCardProps & {
  readonly refused: string | null;
  readonly text: string;
  readonly setText: (text: string) => void;
  readonly ask: (asked: string) => void;
  readonly field: RefObject<HTMLInputElement>;
  readonly submit: (event: FormEvent) => void;
}): ReactElement {
  // A chat agent is messaged, as in its Chat; any other text-shaped entry is asked.
  // A caller the list refuses sending is not invited to (the read-only box says what he can do instead: open the agent and read).
  const verb = shape.kind === "text" && shape.chat === true ? "Message" : "Ask";
  return (
    <>
      {shape.kind === "text" && examples.length > 0 && (
        <div className="agent-chips" role="group" aria-label={`Examples for ${entry.label}`}>
          {examples.map((example, index) => (
            <button key={example} type="button" className="chip" data-testid="example-chip" data-key={index + 1} title={refused ?? example} disabled={sending || refused !== null}
              {...(refused === null ? {} : { "data-refused": "true" })}
              onClick={() => ask(example)}><span className="chip-text">{example}</span></button>
          ))}
        </div>
      )}
      {shape.kind === "text" ? (<>
        <form className="ask" onSubmit={submit} aria-busy={sending} {...(refused === null ? {} : { "data-refused": "true" })}>
          <label className="sr-only" htmlFor={`ask-${entry.id}`}>{verb} {entry.label}</label>
          <input id={`ask-${entry.id}`} ref={field} className="ask-field" data-card-primary data-testid="ask-box" autoComplete="off" value={text}
            placeholder={refused === null ? `${verb} ${entry.label}…` : `Open ${entry.label} to read its conversations`} onChange={(event) => setText(event.target.value)} readOnly={sending || refused !== null}
            {...(refused === null ? {} : { "aria-readonly": true, "aria-describedby": `ask-refused-${entry.id}` })} />
          <button type="submit" className="ask-send" aria-label={`Send to ${entry.label}`} title={refused ?? "Send (Enter)"} data-empty={text.trim() === ""}
            data-testid="ask-send" disabled={refused !== null} {...(refused === null ? {} : { "data-refused": "true" })}>
            <Icon name="enter" />
          </button>
        </form>
        {refused !== null && <p id={`ask-refused-${entry.id}`} className="quiet refused-note ask-refused" data-testid="ask-refused">{refused}</p>}
      </>) : (
        <div className="agent-input">
          <span className="agent-input-words">
            {shape.kind === "structured" && shape.fields.length > 0 ? <>Input: <code>{shape.fields.join(", ")}</code></>
              : <span data-testid="agent-input-guide">{exampleInput((entry as unknown as { readonly examples?: readonly string[] }).examples) !== undefined ? "Opens with an example input to edit" : "Takes a JSON input, typed on its page"}</span>}
          </span>
          {/* The card has no field for this input, so its button opens the page that has one, and says so. */}
          <button type="button" className="button" data-variant="secondary" data-card-primary data-testid="card-run" aria-label={`Open ${entry.label}`} onClick={onOpen}>
            Open <Icon name="arrow" size={14} />
          </button>
        </div>
      )}
    </>
  );
}
