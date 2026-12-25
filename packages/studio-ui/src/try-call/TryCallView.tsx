// Try this call (STUDIO-10X §6.13, G6; LangGraph's node → View LLM Runs → Playground, in place): one model call of a step,
// opened in the step view's place in the left column, the map still on the right. The person changes the model, the
// temperature, the agent's instructions (the system message), what the user said, or the tools offered, and Run sends
// that one call through the project's providers (`POST /runs/{id}/calls/{callId}/try`): no run is made, nothing else
// runs again, and a tool call the model asks for is said ("would call … · not run"), never run. The fields open on what
// the turn ran the call with (the server's starting point: its setting's temperature and tools, else the agent's), so
// Run with nothing changed is the recorded call again. Each answer is a column beside the original, newest first, with
// its time, tokens and cost (or "not priced"). It says plainly that nothing is applied to the agent until the person
// chooses Use for new turns or Rerun from this step (useTrySettings.ts), and what those write: the setting the turn ran
// with plus what was tried. The composer is out of sight while it is open (§6.13 takes the column), kept with its text.
//
// Calm rule 14: back, the model, the temperature, the instructions, the user's message, the tools offered (one list, one
// tab stop), Run, and after a try the two choices; "Call k of N" is one select when the step made several calls.

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { keysReach } from "../app/modal-stack.js";
import { getPrices, tryRunCall, type StudioCallTryResult, type StudioTraceModelCall } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { nodeTitle } from "../story/step-rows.js";
import type { StudioCallTryStart, StudioForkPlan, StudioGraphDocument } from "@omega/studio-protocol/client";
import { usePresets } from "../presets/usePresets.js";
import type { RunModel } from "../run/run-model.js";
import { SafeText } from "../render/SafeText.js";
import {
  basisWords, callPlace, changedFields, cutWords, isCut, changedWords, earlierText, earlierWords, plannedWords, resultLine, settingName, settingsOf, startingEdits, tryOrigin, tryOriginKey, tryRequest,
  type TryEdits
} from "./try-request.js";
import { tryPlanLines } from "./try-plan.js";
import { useTrySettings } from "./useTrySettings.js";
import { LazyPromptPlayground } from "./LazyPromptPlayground.js";
import "./try-call.css";

/** The most tries kept beside the original (§6.13: four columns at most). */
export const MAX_TRIES = 3;

export interface TryCallViewProps {
  readonly run: RunModel;
  readonly entryId: string;
  readonly agent: string;
  readonly nodeId: string;
  readonly stepName: string;
  /** The step's model calls, in the order they began, and the one tried. */
  readonly calls: readonly StudioTraceModelCall[];
  readonly index: number;
  readonly pick: (index: number) => void;
  /** What the turn ran the call with, the tools a try may offer, and the setting the turn ran with (`GET .../try`). */
  readonly start: StudioCallTryStart;
  /** The agent of this step can take a setting (an agent node Studio can change). */
  readonly settable: boolean;
  readonly close: () => void;
  readonly openRun: ((runId: string, threadId: string | null) => void) | undefined;
  readonly graph: StudioGraphDocument | undefined;
}

type Tried = { readonly result: StudioCallTryResult; readonly number: number };

export function TryCallView(props: TryCallViewProps): ReactElement {
  const { run, nodeId, stepName, calls, index, close, start } = props;
  const call = calls[index]!.call;
  // The call and its starting point are read again as the page moves (the trace re-read, a reconnect): the try starts
  // again only when it is another call or another starting point, never because the same one was read again.
  const originKey = tryOriginKey(call.callId, start);
  const origin = useMemo(() => tryOrigin(call, start), [originKey]);
  const [edits, setEdits] = useState<TryEdits>(() => startingEdits(origin));
  const [tries, setTries] = useState<readonly Tried[]>([]);
  const [running, setRunning] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  // A refusal still met on Run (a 403), in the role's words: said in the refused-note look, the panel and its way back kept.
  const [refusal, setRefusal] = useState<string | undefined>();
  const [playground, setPlayground] = useState(false);
  const { connection } = useConnection();
  const presets = usePresets(props.entryId);
  const settings = useTrySettings({ run, entryId: props.entryId, nodeId, stepName, agent: props.agent, presets, basis: start.setting, openRun: props.openRun });
  const models = useModelChoices(call.model, calls);
  const title = useRef<HTMLHeadingElement>(null);
  const ids = useId();
  useEffect(() => { setEdits(startingEdits(origin)); setTries([]); setProblem(undefined); setRefusal(undefined); title.current?.focus({ preventScroll: true }); }, [origin]);
  const changed = changedFields(origin, edits);
  const request = tryRequest(origin, edits);

  const runTry = () => {
    if (!("request" in request) || running) return;
    setRunning(true); setProblem(undefined); setRefusal(undefined);
    connection.call((api) => tryRunCall(api, run.runId, call.callId, request.request)).then(
      (result) => { setRunning(false); setTries((list) => [{ result, number: (list[0]?.number ?? 0) + 1 }, ...list].slice(0, MAX_TRIES)); },
      (error: unknown) => {
        setRunning(false);
        const said = refusedOnAttempt(error, "calls:try", connection.info);
        if (said === undefined) setProblem(error instanceof Error ? error.message : String(error)); else setRefusal(said);
      }
    );
  };
  // Esc goes back to the step; ⌘↵ runs. Both before the workspace's own keys (which would close the step view).
  const latest = useRef({ close, runTry, playground });
  latest.current = { close, runTry, playground };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A sheet over it keeps its keys: Esc is its own, and no call is sent behind it.
      if (event.defaultPrevented || !keysReach(document.querySelector('[data-testid="try-call-title"]'))) return;
      if (event.key === "Escape") { event.preventDefault(); latest.current.close(); }
      else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !latest.current.playground) { event.preventDefault(); latest.current.runTry(); }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);
  const set = (patch: Partial<TryEdits>) => setEdits((current) => ({ ...current, ...patch }));
  const others = origin.messages.map((message, at) => ({ message, at })).filter(({ at }) => at !== origin.systemAt && at !== origin.userAt);
  const userChanged = edits.user !== startingEdits(origin).user;
  const place = callPlace(index, calls.length);
  const tried = tries.length > 0;
  const setting = settingsOf(origin, edits);
  // One filled button (calm rule 2): Run, until Rerun from this step is offered.
  const rerunShown = tried && props.settable && changed.settings.length > 0 && settings.done === undefined && settings.plan.state === "ready";

  return (
    <section className="try-call" data-testid="try-call" data-node-id={nodeId} aria-label={`Try this call of ${stepName}`}>
      <header className="step-view-head">
        <button type="button" className="text-button" onClick={close} data-testid="try-call-back">← {stepName}</button>
        <div className="try-call-mode-tabs" role="tablist" aria-label="Try call mode">
          <button type="button" role="tab" aria-selected={!playground} className="text-button try-call-mode-tab"
            onClick={() => setPlayground(false)} data-testid="try-call-mode-try">
            Try call
          </button>
          <button type="button" role="tab" aria-selected={playground} className="text-button try-call-mode-tab"
            onClick={() => setPlayground(true)} data-testid="try-call-mode-playground">
            Prompt Playground
          </button>
        </div>
        {place !== undefined && (
          <select className="try-call-pick" aria-label="Which call of this step" value={index} onChange={(event) => props.pick(Number(event.target.value))}
            data-testid="try-call-pick">
            {calls.map((item, at) => <option key={item.id} value={at}>{callPlace(at, calls.length)} · {item.call.model}</option>)}
          </select>
        )}
      </header>
      {playground ? (
        <LazyPromptPlayground
          runId={run.runId}
          callId={call.callId}
          nodeId={nodeId}
          stepName={stepName}
          origin={origin}
          initialEdits={edits}
          models={models}
          onBackToTry={() => setPlayground(false)}
        />
      ) : (
      <>
      <h2 className="step-view-title" tabIndex={-1} ref={title} data-testid="try-call-title">Try {place === undefined ? "the call" : place.toLowerCase()} of {stepName}</h2>
      <p className="try-call-note" data-testid="try-call-note">
        One model call, sent again with what you change. Nothing else runs, no tool runs, and nothing is applied to {props.agent}.
      </p>
      <div className="try-call-fields">
        <label className="try-call-field">
          <span className="step-view-label quiet">Model</span>
          <input type="text" list={`${ids}-models`} value={edits.model} spellCheck={false} onChange={(event) => set({ model: event.target.value })} data-testid="try-call-model" />
          <datalist id={`${ids}-models`}>{models.map((model) => <option key={model} value={model} />)}</datalist>
        </label>
        <label className="try-call-field try-call-temperature">
          <span className="step-view-label quiet">Temperature</span>
          <input type="text" inputMode="decimal" placeholder="none" value={edits.temperature} onChange={(event) => set({ temperature: event.target.value })}
            data-testid="try-call-temperature" />
        </label>
      </div>
      {origin.systemAt >= 0 && isCut(origin, origin.systemAt) && (
        <div className="try-call-field" data-testid="try-call-system-cut">
          <span className="step-view-label quiet">Instructions (the system message) · read-only</span>
          <SafeText value={edits.system} />
          <p className="quiet">{cutWords}</p>
        </div>
      )}
      {origin.systemAt >= 0 && !isCut(origin, origin.systemAt) && (
        <label className="try-call-field">
          <span className="step-view-label quiet">Instructions (the system message){changed.settings.includes("instructions") ? " · changed" : ""}</span>
          <textarea value={edits.system} rows={Math.min(14, Math.max(3, edits.system.split("\n").length + 1))} onChange={(event) => set({ system: event.target.value })}
            data-testid="try-call-system" />
        </label>
      )}
      {others.length > 0 && (
        <div className="try-call-others" data-testid="try-call-others">
          <p className="step-view-label quiet">{earlierWords(others.length)}</p>
          <ol className="prompt-list">
            {others.map(({ message, at }) => {
              const text = earlierText(origin, edits, at);
              return (
                <li key={at} className="prompt-message" data-role={message.role}>
                  {text !== undefined ? (
                    <label className="try-call-field">
                      <span className="step-view-label quiet">Earlier {message.role} message {at + 1} (trial-only){text !== message.content ? " · changed" : ""}</span>
                      <textarea value={text} rows={Math.min(10, Math.max(2, text.split("\n").length + 1))}
                        onChange={(event) => {
                          const value = event.target.value;
                          setEdits((current) => ({ ...current, earlier: { ...(Object.hasOwn(current, "earlier") ? current.earlier : undefined), [at]: value } }));
                        }} data-testid={`try-call-context-${at}`} />
                    </label>
                  ) : (
                    <>
                      <span className="prompt-role">{message.role} · read-only</span>
                      {message.content !== "" && <SafeText value={message.content} />}
                    </>
                  )}
                  {Object.hasOwn(message, "toolCalls") && message.toolCalls !== undefined && <span className="muted">Called {message.toolCalls.map((item) => item.name).join(", ")}</span>}
                </li>
              );
            })}
          </ol>
        </div>
      )}
      {origin.userAt >= 0 && isCut(origin, origin.userAt) && (
        <div className="try-call-field" data-testid="try-call-user-cut">
          <span className="step-view-label quiet">What the user said · read-only</span>
          <SafeText value={edits.user} />
          <p className="quiet">{cutWords}</p>
        </div>
      )}
      {origin.userAt >= 0 && !isCut(origin, origin.userAt) && (
        <label className="try-call-field">
          <span className="step-view-label quiet">What the user said{userChanged ? " · changed (input, not a setting)" : ""}</span>
          <textarea value={edits.user} rows={Math.min(10, Math.max(2, edits.user.split("\n").length + 1))} onChange={(event) => set({ user: event.target.value })}
            data-testid="try-call-user" />
        </label>
      )}
      {origin.tools !== undefined && origin.tools.length > 0 && (
        <ToolsOffered all={origin.tools} chosen={edits.tools ?? origin.tools} set={(tools) => set({ tools })} />
      )}
      <div className="try-call-run">
        {/* Never greyed (calm rule 5): a field that cannot be sent says why beside it, and a second press while it runs does nothing. */}
        <button type="button" className="button" data-variant={rerunShown ? "secondary" : "primary"}
          aria-busy={running} onClick={runTry} data-testid="try-call-run">{running ? "Running…" : "Run"} <kbd>⌘↵</kbd></button>
        {"problem" in request && <span className="form-problem" role="alert">{request.problem}</span>}
        {problem !== undefined && <span className="problem" role="alert" data-testid="try-call-problem">{problem}</span>}
        {refusal !== undefined && <span role="alert" data-testid="try-call-refused"><RefusedNote reason={refusal} /></span>}
      </div>
      <div className="try-call-columns" data-testid="try-call-columns">
        <Column label="Original" testId="try-call-original" line={resultLine({ durationMs: call.durationMs ?? 0, usage: call.usage, costUsd: call.costUsd, model: call.model })}
          model={call.model} reply={call.content?.response ?? ""} planned={call.toolCalls.map((tool) => `called ${tool.name}`)} />
        {tries.map(({ result, number }) => (
          <Column key={number} label={`Try ${number} · ${changedWords(result.changed)}`} testId="try-call-result" line={resultLine(result)} model={result.model}
            reply={result.reply} planned={result.plannedToolCalls.map(plannedWords)} route={result.route} />
        ))}
      </div>
      {tried && (
        <section className="try-call-apply" data-testid="try-call-apply" aria-label="What to do with these settings">
          <p className="try-call-not-applied" data-testid="try-call-not-applied">
            {settings.done ?? `Not applied to ${props.agent}: what it runs with has not changed.`}
          </p>
          {!props.settable && <p className="quiet">Studio can't change the settings of {stepName}'s agent (it is written inline), so a try stays a try.</p>}
          {props.settable && changed.settings.length === 0 && <p className="quiet">Change the model, temperature, instructions or tools to keep them. What the user said is the turn's input, not a setting.</p>}
          {props.settable && changed.settings.length > 0 && settings.done === undefined && (
            <>
              {settings.plan.state === "ready" && <PlanLines plan={settings.plan.plan} nodeId={nodeId} graph={props.graph} />}
              {settings.plan.state === "none" && <p className="quiet" data-testid="try-call-no-rerun">{settings.plan.why}</p>}
              {settings.plan.state === "loading" && <p className="muted" aria-busy="true">Working out what a rerun from this step would run…</p>}
              {/* Rule 13: Rerun is there only once its plan is on screen; a second press while it writes does nothing. */}
              <div className="try-call-choices" aria-busy={settings.busy}>
                {settings.plan.state === "ready" && (
                  <button type="button" className="button" data-variant="primary" onClick={() => { if (!settings.busy) settings.rerun(setting); }} data-testid="try-call-rerun">
                    {settings.plan.newCode ? "Rerun from this step on your new code" : "Rerun from this step"}
                  </button>
                )}
                <button type="button" className="text-button" onClick={() => { if (!settings.busy) settings.useForNewTurns(setting); }} data-testid="try-call-keep">
                  Use for new turns
                </button>
                {settings.busy && <span className="muted">Writing the setting…</span>}
              </div>
              <p className="quiet" data-testid="try-call-setting-note">
                Both put {changedWords(changed.settings)} into the setting "{settingName(stepName)}", on top of {basisWords(start.setting)}: everything else
                runs as this turn ran it{changed.message ? "; chat edits are trial-only, not saved in reusable settings, and the rerun keeps its recorded input" : ""}.
              </p>
            </>
          )}
          {settings.problem !== undefined && <p className="problem" role="alert" data-testid="try-call-apply-problem">{settings.problem}</p>}
        </section>
      )}
      </>
      )}
    </section>
  );
}

/** What a rerun from this step would do, from the server's dry run (rule 13: shown before it starts), the tried step running again with new settings. */
function PlanLines({ plan, nodeId, graph }: { readonly plan: StudioForkPlan; readonly nodeId: string; readonly graph: StudioGraphDocument | undefined }): ReactElement {
  return (
    <ul className="fork-lines try-call-plan" data-testid="try-call-plan" aria-label="What Rerun from this step would do">
      {tryPlanLines(plan, nodeId, (id) => nodeTitle(graph, id)).map((line) => (
        <li key={line.id} className={line.tone === "warn" ? "fork-line tone-warning" : "fork-line"} data-line={line.id}>
          {line.pieces.map((piece, at) => <span key={at} className={piece.code === true ? "try-call-step-name" : undefined}>{piece.text}</span>)}
        </li>
      ))}
    </ul>
  );
}

function Column({ label, testId, line, model, reply, planned, route }: {
  readonly label: string; readonly testId: string; readonly line: string; readonly model: string; readonly reply: string; readonly planned: readonly string[];
  readonly route?: StudioCallTryResult["route"];
}): ReactElement {
  const routeWords = route?.kind === "project-provider" ? `via your project's provider (${route.providerId})`
    : route?.kind === "studio-direct" ? `direct to ${route.vendor}${route.host === undefined ? "" : ` (${route.host})`}`
    : route?.kind === "one-key" ? "through your Future AGI key (uses Future AGI credits)"
    : undefined;
  return (
    <article className="try-call-column" data-testid={testId}>
      <h3 className="try-call-column-title">{label}</h3>
      <p className="quiet try-call-line">{model} · {line}</p>
      {routeWords !== undefined && (
        <p className="quiet try-call-line" data-testid="try-call-route">{routeWords}</p>
      )}
      {reply !== "" ? <SafeText value={reply} /> : <p className="muted">No text: the model only asked for tools.</p>}
      {planned.length > 0 && <ul className="try-call-planned" data-testid="try-call-planned">{planned.map((item, at) => <li key={at}>{item}</li>)}</ul>}
    </article>
  );
}

/** The tools offered, as one list with one tab stop (Space or a click turns a tool on or off). */
function ToolsOffered({ all, chosen, set }: { readonly all: readonly string[]; readonly chosen: readonly string[]; readonly set: (tools: readonly string[]) => void }): ReactElement {
  const [active, setActive] = useState(0);
  const flip = (tool: string) => set(chosen.includes(tool) ? chosen.filter((item) => item !== tool) : all.filter((item) => item === tool || chosen.includes(item)));
  const onKey = (event: ReactKeyboardEvent<HTMLElement>, at: number) => {
    const moves: Record<string, number> = { ArrowDown: at + 1, ArrowRight: at + 1, ArrowUp: at - 1, ArrowLeft: at - 1, Home: 0, End: all.length - 1 };
    if (event.key in moves) {
      event.preventDefault();
      const next = Math.max(0, Math.min(all.length - 1, moves[event.key]!));
      setActive(next);
      (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
    } else if (event.key === " " || event.key === "Enter") { event.preventDefault(); flip(all[at]!); }
  };
  return (
    <div className="try-call-field">
      <span className="step-view-label quiet" id="try-call-tools-label">Tools offered ({chosen.length} of {all.length}; the model may ask for them, none runs)</span>
      <ul className="try-call-tools" role="listbox" aria-multiselectable="true" aria-labelledby="try-call-tools-label" data-testid="try-call-tools">
        {all.map((tool, at) => (
          <li key={tool} role="option" aria-selected={chosen.includes(tool)} tabIndex={at === active ? 0 : -1} data-tool={tool}
            onClick={() => { setActive(at); flip(tool); }} onKeyDown={(event) => onKey(event, at)}>
            <span aria-hidden="true">{chosen.includes(tool) ? "☑" : "☐"}</span> {tool}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Models to pick from: the recorded one, the step's other calls', and every model with a price here. */
function useModelChoices(recorded: string, calls: readonly StudioTraceModelCall[]): readonly string[] {
  const { connection } = useConnection();
  const [priced, setPriced] = useState<readonly string[]>([]);
  useEffect(() => {
    let alive = true;
    connection.call((api) => getPrices(api)).then((table) => { if (alive) setPriced(table.prices.map((row) => row.model)); }, () => undefined);
    return () => { alive = false; };
  }, [connection]);
  return [...new Set([recorded, ...calls.map((item) => item.call.model), ...priced])];
}
