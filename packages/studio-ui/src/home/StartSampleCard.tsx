// The empty project's "Start from a sample" card (STUDIO-10X §6.2 "Empty project", §6.2.1): one concern, the view. It
// names the sample Studio ships and its agents; "Use this sample" asks first ("Create ./studio-samples/support-desk
// here?", the only write to the person's disk, said whole) and Create writes it. Once created it says so, and Home
// shows the agents as soon as omega dev has loaded them. When a sample cannot be created here, the card is one plain
// line saying why, with no button (calm rule 5). The page that can't act (omega dev stopped) shows no button at all.
// A Studio installed without its samples gives the next step instead, under an action heading, "Make a first agent",
// never one promising a sample it cannot give: omega dev's reason opens with the step and holds the command for the
// omega that started it between backticks (start-sample.ts). The card shows the words before it, the command on its
// own line as the Add Studio to my code card shows its file, Copy command, then the words after it (when Studio shows
// the agent). A folder that already has a project gets no command but the Add Studio to my code card, which the reason
// names, under the same heading. The browser never makes up a command or a step; any other reason is shown as it is,
// under "Start from a sample".

import { useEffect, useRef, type ReactElement } from "react";
import type { StudioSampleCreated, StudioSampleList } from "@omega/studio-protocol/client";
import { CopyButton } from "../connection/CopyButton.js";
import { ADD_STUDIO_TITLE } from "./EmptyProject.js";

export const SAMPLES_LOADING = "Reading samples…";
// Site claims gate CT (activation-001, approvals 165ec4f5) approved these words.
export const SAMPLES_FAILED = "Studio could not read the samples";
export const SAMPLES_EMPTY = "No samples are available.";
export const SAMPLES_RETRY = "Read samples again";

/** The failed read in words: the read's own reason after a colon, as Home's agents-list failure does, else a sentence. */
export function samplesFailedLine(message?: string): string {
  const said = message?.trim();
  return said ? `${SAMPLES_FAILED}: ${said}` : `${SAMPLES_FAILED}.`;
}

/** The card's heading while it offers a sample, and while the catalog is read or failed. */
export const SAMPLE_TITLE = "Start from a sample";
/** Its heading when Studio has no sample but omega dev gave the next step: the action, not the sample it cannot give. */
export const FIRST_AGENT_TITLE = "Make a first agent";

/** The button that copies the command: named apart from the manifest card's Copy on the same page. */
export const COPY_COMMAND = "Copy command";

/** A reason that names one command between backticks (and no other backtick): the words around it, and the command. */
export function reasonCommand(reason: string | null | undefined): { readonly before: string; readonly command: string; readonly after: string } | undefined {
  const parts = reason?.split("`");
  if (parts === undefined || parts.length !== 3) return undefined;
  const [before = "", command = "", after = ""] = parts;
  return command.trim() === "" ? undefined : { before, command, after };
}

/** Whether an empty catalog's reason is a next step: a command to run, or the Add Studio to my code card on this page. */
export function reasonIsStep(reason: string | null | undefined): boolean {
  return reasonCommand(reason) !== undefined || reason?.includes(ADD_STUDIO_TITLE) === true;
}

export type StartSamplePhase = "idle" | "asking" | "creating" | "created";

export interface StartSampleCardProps {
  readonly list: StudioSampleList;
  readonly project: string;
  readonly phase: StartSamplePhase;
  readonly created?: StudioSampleCreated | undefined;
  readonly problem?: string | undefined;
  /** The page can act (omega dev answers with this page's key). */
  readonly live: boolean;
  readonly onAsk: () => void;
  readonly onCreate: () => void;
  readonly onCancel: () => void;
}

/**
 * An advertised catalog keeps its slot while being read, after failure, or when no samples were shipped: then, when
 * omega dev's reason is a next step, under "Make a first agent", with the command on its own line and Copy command
 * while the page can act.
 */
export function StartSampleNotice({ state, reason, message, live = false, onRetry }: {
  readonly state: "loading" | "failed" | "empty";
  readonly reason?: string | null;
  /** The failed read's own reason. */
  readonly message?: string | undefined;
  readonly live?: boolean;
  readonly onRetry?: () => void;
}): ReactElement {
  const step = state === "empty" && reasonIsStep(reason);
  const next = state === "empty" ? reasonCommand(reason) : undefined;
  const before = next?.before.trim();
  const after = next?.after.trim();
  return (
    // An empty catalog keeps the card's test id (as at RC1); loading and failed are notices, not the ready card, so a
    // wait for the card does not end on them. The heading keeps its id: it names the region.
    <section className="start-card start-sample" aria-labelledby="start-sample" data-testid={state === "empty" ? "start-sample" : "start-sample-notice"} data-state={state}
      aria-busy={state === "loading" ? true : undefined}>
      <h2 id="start-sample" className="start-card-title">{step ? FIRST_AGENT_TITLE : SAMPLE_TITLE}</h2>
      {next !== undefined ? (
        // The next step is the card's message, not an aside, so none of it is quiet: where to run the command, the
        // command (selected whole with one click), Copy command under it as under the manifest, then when the agent shows.
        <>
          {before ? <p data-testid="start-sample-reason">{before}</p> : null}
          <pre className="snippet start-sample-command" data-testid="start-sample-command">{next.command}</pre>
          {live && <CopyButton text={next.command} label={COPY_COMMAND} testId="start-sample-copy" />}
          {after ? <p data-testid="start-sample-shows">{after}</p> : null}
        </>
      ) : (
        <p className={state === "failed" ? "problem" : state === "loading" ? "muted" : step ? undefined : "quiet"}
          role={state === "failed" ? "alert" : state === "loading" ? "status" : undefined}
          data-testid={state === "empty" ? "start-sample-reason" : `start-sample-${state}`}>
          {state === "loading" ? SAMPLES_LOADING : state === "failed" ? samplesFailedLine(message) : reason?.trim() ? reason : SAMPLES_EMPTY}
        </p>
      )}
      {state === "failed" && live && onRetry !== undefined && (
        <button type="button" className="button" data-variant="secondary" onClick={onRetry} data-testid="start-sample-retry">{SAMPLES_RETRY}</button>
      )}
    </section>
  );
}

export function StartSampleCard({ list, project, phase, created, problem, live, onAsk, onCreate, onCancel }: StartSampleCardProps): ReactElement {
  const sample = list.samples[0];
  const create = useRef<HTMLButtonElement>(null);
  const use = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  // Asking moves focus to Create; Cancel gives it back to "Use this sample".
  useEffect(() => {
    if (phase === "asking") { asked.current = true; create.current?.focus(); }
    else if (phase === "idle" && asked.current) { asked.current = false; use.current?.focus(); }
  }, [phase]);
  if (sample === undefined) return <StartSampleNotice state="empty" reason={list.reason} live={live} />;
  const agents = sample.agents.length;
  return (
    <section className="start-card start-sample" aria-labelledby="start-sample" data-testid="start-sample" data-phase={phase}>
      <h2 id="start-sample" className="start-card-title">{SAMPLE_TITLE}</h2>
      <p><strong className="start-sample-name">{sample.name}</strong>. {sample.purpose}</p>
      <ul className="start-sample-agents" data-testid="start-sample-agents">
        {sample.agents.map((agent) => <li key={agent.label}>{agent.label} <span className="quiet">· {agent.kind}</span></li>)}
      </ul>
      {!list.canCreate && phase !== "created" && list.reason !== null && <p className="quiet" data-testid="start-sample-reason">{list.reason}</p>}
      {live && list.canCreate && phase === "idle" && (
        <button type="button" className="button" data-variant="secondary" ref={use} onClick={onAsk} data-testid="start-sample-use">Use this sample</button>
      )}
      {live && (phase === "asking" || phase === "creating") && (
        <div className="start-sample-ask" role="group" aria-labelledby="start-sample-question" data-testid="start-sample-ask">
          <p id="start-sample-question">
            Create <code>./{sample.folder}</code> here? Studio copies the sample into it and writes <code>omega.studio.json</code>,
            listing its {agents === 1 ? "agent" : `${agents} agents`}. Nothing else in {project} changes.
          </p>
          <div className="start-sample-actions">
            <button type="button" className="button" data-variant="primary" ref={create} onClick={onCreate} aria-busy={phase === "creating"}
              data-testid="start-sample-create">Create</button>
            <button type="button" className="text-button" onClick={onCancel} data-testid="start-sample-cancel">Cancel</button>
          </div>
        </div>
      )}
      {phase === "created" && created !== undefined && (
        <p role="status" data-testid="start-sample-created">
          Created <code>./{created.folder}</code> and <code>{created.manifest}</code>. Its agents show here as soon as omega dev has loaded them.
        </p>
      )}
      {problem !== undefined && <p className="problem" role="alert" data-testid="start-sample-problem">Not created: {problem}</p>}
    </section>
  );
}
