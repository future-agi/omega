// Settings for a node (STUDIO-10X §6.11 entry point 2; LangGraph Studio's node gear, local): one concern. The gear on an
// agent's card, or Settings in its step view's ⋯, opens this in the left column (the map stays full on the right). The
// node's model, temperature, instructions and tools. The instructions box holds the text the node runs with, the code's
// own until a setting changes it, so a person edits it in place (one changed line is one changed line), and the lines
// changed from the code are marked under it with the count in words ("instructions (+1 line)"); emptying the box puts
// the code's back. The model box is empty for "as written", suggests the entry's models that can run here, and refuses
// one that cannot (no credential for its provider, or nothing that would run it). Save writes what differs from the
// code as the chosen setting's next version (or a new setting, chosen at once), so the next turn runs with it and the
// composer's line says so (calm rule 11). Then, on a turn where the node ran, Rerun from this step shows the server's dry
// run with that setting (what runs again with it, what is reused, what asks again) before any model is called, and
// starts a version of the turn. No code annotation is needed for these four (`config.nodes[nodeId]`). The form, the next
// runs and the rerun use one version of the chosen setting: the version pinned for the next runs when there is one, else
// the active version, and the setting line names it.
//
// Save is a write of an assistant: a new one (assistants:create) while the graph runs as written, else the chosen one's next
// version (assistants:edit). A caller whose list (info.caller.may) refuses that write reads the settings and cannot change them:
// every field is read-only, and Save shows, off in the one refused-control look, with "Your role can't …" on its own line under it,
// so a viewer is never handed a form only to be refused on Save. A 403 that still comes back is said in the same voice
// (refusedOnAttempt); any other failure keeps its own words.

import { knownAgentName } from "../story/agent-name.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from "react";
import type { StudioLineDiff } from "@omega/studio-protocol/client";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { ModelCreditsNote } from "../add-model/ModelCreditsNote.js";
import { rerunIndexOf } from "../editor/code-edit.js";
import { RerunFromStep } from "../fork/RerunFromStep.js";
import { nodeName } from "../graph/node-words.js";
import { stepCheckpoints, type RunModel } from "../run/run-model.js";
import {
  changeableAgentOf, changedWords, hasOneAgent, instructionsChange, lineWords, modelChoices, modelNote, sameDraft, settingsDraftOf, settingsProblem, settledDraft,
  withNodeSettings,
  type NodeSettingsDraft, type WrittenAgent
} from "./node-settings.js";
import { ownLabel } from "./assistant-words.js";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt, useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { readModelKeys, useModelKeys } from "./useModelKeys.js";
import { usePresets } from "./usePresets.js";
import "../editor/editor.css";
import "./presets.css";

/** Before the catalog is read: nothing written is known yet (the form is not shown). */
const UNKNOWN: WrittenAgent = { model: "", instructions: "" };
/** The most changed lines marked under the box; the rest are counted. */
const MARKED_LINES = 12;

export interface NodeSettingsProps {
  readonly entryId: string;
  readonly nodeId: string;
  readonly graph: StudioGraphDocument | undefined;
  readonly run: RunModel | undefined;
  /** "Turn 1 · v1 · step 2 of 4". */
  readonly where: string | undefined;
  readonly close: () => void;
  readonly openRun: (runId: string, threadId: string | null) => void;
}

export function NodeSettings({ entryId, nodeId, graph, run, where, close, openRun }: NodeSettingsProps): ReactElement {
  const presets = usePresets(entryId);
  const agent = changeableAgentOf(presets.catalog, nodeId);
  const node = graph?.nodes.find((item) => item.id === nodeId);
  const name = node === undefined ? nodeId : nodeName(node);
  const nameOf = (id: string) => { const found = graph?.nodes.find((item) => item.id === id); return found === undefined ? id : nodeName(found); };
  const chosen = presets.chosen;
  const written = agent ?? UNKNOWN;
  const modelKeys = useModelKeys();
  const models = useMemo(() => modelChoices(presets.catalog?.options.agents ?? [], written, modelKeys), [presets.catalog, written, modelKeys]);
  // The version the next runs use: the pinned one (a pin that is gone already reads as none), else the active one.
  const shownVersion = chosen === null ? 0 : presets.version ?? chosen.activeVersion;
  const shownConfig = useMemo(() => chosen?.versions.find((version) => version.version === shownVersion)?.config ?? {}, [chosen, shownVersion]);
  const oneAgent = hasOneAgent(presets.catalog);
  const saved = useMemo(() => settingsDraftOf(shownConfig, nodeId, written, oneAgent), [shownConfig, nodeId, written, oneAgent]);
  const [draft, setDraft] = useState<NodeSettingsDraft>(saved);
  const [problem, setProblem] = useState<string | undefined>();
  const [note, setNote] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const key = `${chosen?.id ?? ""}:${shownVersion}:${nodeId}`;
  const savedJson = JSON.stringify(saved);
  const shown = useRef({ key, saved });
  // Another setting, version or node shown: the form starts from it, before the page paints. The code's own text arriving
  // (the catalog read after the form opened) or changing (a code reload) moves the form with it only while nothing in it
  // was changed: what a person typed is never replaced.
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = { key, saved };
    if (before.key !== key) { setDraft(saved); setProblem(undefined); return; }
    setDraft((now) => (sameDraft(now, before.saved) ? saved : now));
  }, [key, savedJson]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { title.current?.focus({ preventScroll: true }); }, [nodeId]);
  // Unsaved changes: what Save would write differs from what the setting gives (an emptied box is the code's own).
  const dirty = !sameDraft(settledDraft(draft, written), saved);
  const steps = run === undefined ? [] : stepCheckpoints(run);
  const index = rerunIndexOf(steps, nodeId);
  // A rerun has something to run with once a setting is chosen, or (as written) when the turn ran with one.
  const ranWith = run?.view?.preset ?? null;
  // The write Save makes, and whether the caller's list refuses it (then nothing here can be changed).
  const ability = chosen === null ? "assistants:create" : "assistants:edit";
  const refused = useCallerRefusal(ability);
  const connection = useOptionalConnection()?.connection;
  const info = connection?.info;

  const save = (event?: FormEvent) => {
    event?.preventDefault();
    if (saving || !dirty || refused !== null) return;
    const why = settingsProblem(draft, written, models);
    if (why !== undefined) { setProblem(why); return; }
    setProblem(undefined);
    setSaving(true);
    const config = withNodeSettings(shownConfig, nodeId, draft, written, oneAgent);
    const words = changedWords(draft, written);
    const noteText = `${name}: ${words ?? "as written"}`;
    const write = () => chosen === null
      ? presets.write((api) => api.createPreset(entryId, { name: `${name} settings`, config, note: noteText }))
      : presets.write((api) => api.createPresetVersion(chosen.id, { config, note: noteText }));
    // Before the list of keys has come, another model is checked against it first: one that cannot run here is not saved.
    const model = draft.model.trim();
    const unread = modelKeys === undefined && model !== "" && model !== written.model ? connection : undefined;
    const checked = unread === undefined ? write() : readModelKeys(unread).then((keys) => {
      const late = settingsProblem(draft, written, modelChoices(presets.catalog?.options.agents ?? [], written, keys));
      if (late !== undefined) throw new Error(late);
      return write();
    });
    checked.then((preset) => { presets.choose(preset.id); setNote(`Saved as ${preset.name} v${preset.activeVersion}. The next turn runs with it.`); },
      (error: unknown) => setProblem(refusedOnAttempt(error, ability, info) ?? (error instanceof Error ? error.message : String(error)))).finally(() => setSaving(false));
  };
  const keys = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    if (dirty) save();
    else document.querySelector<HTMLButtonElement>('[data-testid="node-settings"] [data-testid="rerun-confirm"]')?.click();
  };
  // A change clears what the last Save said (its refusal no longer describes the form).
  const set = (patch: Partial<NodeSettingsDraft>) => { setDraft({ ...draft, ...patch }); setNote(undefined); setProblem(undefined); };
  const changed = changedWords(draft, written);
  const change = instructionsChange(draft, written);
  const typed = modelNote(draft.model.trim(), written, models);
  const listId = `settings-models-${nodeId}`;
  return (
    <section className="step-view node-settings" data-testid="node-settings" data-node-id={nodeId} aria-label={`Settings for ${name}`} onKeyDown={keys}>
      <header className="step-view-head">
        <button type="button" className="text-button" onClick={close} data-testid="node-settings-back">← Chat</button>
        {where !== undefined && <span className="step-view-where quiet">{where}</span>}
      </header>
      <h2 className="step-view-title" tabIndex={-1} ref={title} data-testid="node-settings-title">Settings for {name}</h2>
      <p className="step-view-meta quiet" data-testid="node-settings-setting">
        {chosen === null ? `Agent: ${ownLabel(entryId, knownAgentName(entryId))}` : `Agent: ${chosen.name} (v${shownVersion}${presets.version === null ? "" : ", pinned"})`}
        {changed === undefined ? "" : ` · changed from code: ${changed}`}
      </p>
      {presets.catalog !== undefined && agent === undefined && (
        <p className="quiet" data-testid="node-settings-none">{name} runs no agent Studio can change, so it has no settings here.</p>
      )}
      {agent !== undefined && (
        <form className="node-settings-form" onSubmit={save}>
          <label className="preset-field"><span>Model <span className="quiet">· as written: {agent.model}</span><ModelCreditsNote entryId={entryId} model={agent.model} /></span>
            <input className="filter" value={draft.model} placeholder="As written" list={models.offered.length > 0 ? listId : undefined} autoComplete="off"
              readOnly={refused !== null} onChange={(event) => set({ model: event.target.value })} data-testid="settings-model" />
          </label>
          {models.offered.length > 0 && (
            <datalist id={listId} data-testid="settings-model-choices">
              {models.offered.map((model) => <option key={model} value={model} />)}
            </datalist>
          )}
          {typed !== undefined && <p className="quiet" data-testid="settings-model-note">{typed}</p>}
          <label className="preset-field"><span>Temperature <span className="quiet">· 0 to 2; empty keeps the code's</span></span>
            <input className="filter" inputMode="decimal" value={draft.temperature} placeholder="As written" onChange={(event) => set({ temperature: event.target.value })}
              readOnly={refused !== null} data-testid="settings-temperature" />
          </label>
          <label className="preset-field"><span>Instructions <span className="quiet" data-testid="settings-instructions-state">
            {change !== undefined ? "· the lines changed from the code are marked below" : draft.instructions.trim() === "" && agent.instructions.trim() !== ""
              ? "· empty: the agent's own instructions run" : "· the agent's own, as written"}</span></span>
            <textarea className="chat-field node-settings-instructions" rows={Math.min(16, Math.max(4, (draft.instructions || agent.instructions).split("\n").length + 1))}
              value={draft.instructions} readOnly={refused !== null} onChange={(event) => set({ instructions: event.target.value })} data-testid="settings-instructions" />
          </label>
          {change !== undefined && <ChangedLines change={change} />}
          {agent.tools !== null && agent.tools.length > 0 && (
            <fieldset className="preset-tools" data-testid="settings-tools" disabled={refused !== null}>
              <legend>Tools</legend>
              <label><input type="checkbox" checked={draft.tools === null} onChange={(event) => set({ tools: event.target.checked ? null : [...agent.tools!] })}
                data-testid="settings-tools-all" /> All the agent's tools</label>
              {draft.tools !== null && agent.tools.map((tool) => (
                <label key={tool}><input type="checkbox" checked={draft.tools!.includes(tool)} data-testid="settings-tool" data-tool={tool}
                  onChange={(event) => set({ tools: event.target.checked ? [...draft.tools!, tool] : draft.tools!.filter((item) => item !== tool) })} /> {tool}</label>
              ))}
            </fieldset>
          )}
          {problem !== undefined && <p className="problem" role="alert" data-testid="settings-problem">{problem}</p>}
          {note !== undefined && problem === undefined && <p className="quiet" role="status" data-testid="settings-saved">{note}</p>}
          {/* Refused, Save stays in view, off, with its reason on the line under it: the settings read as ones this caller can't change. */}
          {(dirty || refused !== null) && (
            <div className="sheet-actions">
              <div className="refused-control">
                <button type="submit" className="button" data-variant="primary" aria-busy={saving} data-testid="settings-save" disabled={refused !== null}
                  data-refused={refused === null ? undefined : true} title={refused ?? undefined}>
                  {chosen === null ? "Save as a new agent" : `Save as v${chosen.latestVersion + 1}`}
                </button>
                <RefusedNote reason={refused} className="refused-line" />
              </div>
              {refused === null && (
                <button type="button" className="text-button" onClick={() => { setDraft(saved); setProblem(undefined); }} data-testid="settings-discard">Discard changes</button>
              )}
            </div>
          )}
        </form>
      )}
      {agent !== undefined && index >= 0 && (
        <RerunFromStep run={run} nodeId={nodeId} index={index} extra={{ preset: chosen === null ? null : { id: chosen.id, version: shownVersion } }}
          ready={!dirty && (chosen !== null || ranWith !== null)} version={key} nameOf={nameOf} openRun={openRun} primary={!dirty} />
      )}
      {agent !== undefined && index < 0 && run !== undefined && (
        <p className="quiet" data-testid="settings-no-rerun">{name} did not run in this turn, so there is no step to rerun from; the next turn runs with the agent.</p>
      )}
    </section>
  );
}

/** The instructions' lines changed from the code, marked + and − (words and colour, calm rule 7); nothing here is a control. */
function ChangedLines({ change }: { readonly change: StudioLineDiff }): ReactElement {
  const lines = change.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.kind !== " ");
  return (
    <div className="code-diff node-settings-change" data-testid="settings-instructions-change" data-added={change.added} data-removed={change.removed}>
      <pre className="code-diff-hunk" aria-label={`Changed from the code: ${lineWords(change)}`}>
        {lines.slice(0, MARKED_LINES).map((line, index) => (
          <span key={index} className={`code-diff-line kind-${line.kind === "+" ? "added" : "removed"}`} data-kind={line.kind}>
            <span className="code-diff-number" aria-hidden="true">{line.after ?? line.before}</span>
            <span className="code-diff-mark">{line.kind === "+" ? "+" : "−"}</span>
            <span className="code-diff-text">{line.text === "" ? " " : line.text}</span>
            {"\n"}
          </span>
        ))}
      </pre>
      {lines.length > MARKED_LINES && <p className="quiet">and {lines.length - MARKED_LINES} more changed lines</p>}
    </div>
  );
}
