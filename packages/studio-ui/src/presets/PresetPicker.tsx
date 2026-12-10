// The assistant choice in the run bar and the chat bar (LangGraph's assistant selector): which assistant the
// next run or message uses, the graph's own assistant for the entry's own code. "Assistants" opens the sheet that creates,
// edits, compares and rolls back assistants; "New agent" beside it opens that sheet on the new-assistant form, with no assistant
// saved and with some. "Make default" says in words what it did. A run that used an assistant says which
// one, quietly. Beside the choice, "New runs use <the choice>" names the current choice in every state (and the default, when the
// choice is another assistant), in the same words as the Assistants sheet (newRunsWords). On a phone the bar has the chip
// (it opens the sheet) and the select on a row of its own, with Make default. Until the entry's assistants have been read, or when an assistant could set nothing on it (no agent to change,
// no context schema, no node fields, no LangGraph configurable values) and it has none, nothing is shown (no teaser).

import { useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { assistantOption, implicitLabel, newRunsWords, ownLabel } from "./assistant-words.js";
import { useMakeDefault } from "./useMakeDefault.js";
import type { StudioRunPreset } from "@omega/studio-protocol/client";
import { takesConfigurable } from "./preset-form.js";
import { LazyPresetSheet } from "./LazyPresetSheet.js";
import { usePresets } from "./usePresets.js";
import { useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import "./presets.css";

export interface PresetPickerProps {
  readonly entryId: string;
  /** The entry's display name as the app shows it ("Support"); the graph's own assistant is named by it, else by the id. */
  readonly entryName?: string | undefined;
  /** The preset the shown run used, if any. */
  readonly ran?: StudioRunPreset | undefined;
  /** No editing (an agent that cannot run). */
  readonly readOnly?: boolean;
}

export function PresetPicker({ entryId, entryName, ran, readOnly = false }: PresetPickerProps): ReactElement | null {
  const presets = usePresets(entryId);
  const [open, setOpen] = useState(false);
  const [startNew, setStartNew] = useState(false);
  const makeDefault = useMakeDefault(entryId, entryName, presets);
  // New agent is off, with the reason, for a caller the server's list refuses creating assistants.
  const newRefused = useCallerRefusal("assistants:create");
  const catalog = presets.catalog;
  if (catalog === undefined) return ran === undefined ? null : <span className="quiet run-preset" data-testid="run-preset">{ran.name} v{ran.version}</span>;
  const { options } = catalog;
  const settable = options.agents.some((agent) => !agent.inline) || options.contextSchema !== null || options.nodes.length > 0
    || takesConfigurable(options);
  const hidden = presets.hidden ?? [];
  if (!settable && catalog.presets.length === 0 && hidden.length === 0 && ran === undefined) return null;
  const id = `preset-picker-${entryId}`;
  const defaultId = catalog.presets.some((preset) => preset.id === catalog.defaultPresetId) ? catalog.defaultPresetId : null;
  const choose = (next: string | null) => { makeDefault.clear(); presets.choose(next); };
  const own = ownLabel(entryId, entryName);
  const chosenName = presets.chosen?.name ?? own;
  const newRuns = newRunsWords(entryId, catalog, presets.chosen, entryName);
  return (
    <div className="preset-picker" data-testid="preset-picker-wrap">
      {ran !== undefined && <span className="quiet run-preset" data-testid="run-preset" title="The agent this run used">{ran.name} v{ran.version}</span>}
      {!readOnly && (
        <>
          <label className="preset-label" htmlFor={id} data-testid="preset-label">Agent</label>
          <button type="button" className="preset-chip" data-testid="preset-chip" title={`Agent: ${chosenName}`}
            aria-label={`Agent: ${chosenName}. Open Agents`} onClick={() => setOpen(true)}>
            <span className="preset-chip-name">{chosenName}</span>
          </button>
          <select id={id} className="preset-select" data-testid="preset-picker" value={presets.chosen?.id ?? ""}
            onChange={(event) => choose(event.target.value === "" ? null : event.target.value)}>
            <option value="" data-testid="preset-option">{implicitLabel(entryId, defaultId === null, entryName)}</option>
            {catalog.presets.map((preset) => (
              <option key={preset.id} data-testid="preset-option" value={preset.id}>{assistantOption(preset, presets.chosen?.id === preset.id ? presets.version : null)}</option>
            ))}
            {/* An assistant this caller sees by name only: listed, not pickable (the server answers a run with it as unknown). */}
            {hidden.map((preset) => (
              <option key={preset.id} data-testid="preset-option" value={preset.id} disabled>{`${preset.name} · name only`}</option>
            ))}
          </select>
          {presets.chosen !== null && presets.chosen.versions.length > 1 && (
            <>
              <label className="sr-only" htmlFor={`${id}-version`}>Version for the next run</label>
              <select id={`${id}-version`} className="preset-select" data-testid="preset-version" value={presets.version === null ? "" : String(presets.version)}
                onChange={(event) => presets.chooseVersion(event.target.value === "" ? null : Number(event.target.value))}>
                <option value="">{`v${presets.chosen.activeVersion} (active)`}</option>
                {presets.chosen.versions.filter((item) => item.version !== presets.chosen!.activeVersion).map((item) => (
                  <option key={item.version} value={String(item.version)}>{`v${item.version}`}</option>
                ))}
              </select>
            </>
          )}
          {makeDefault.button}
          <button type="button" className="link-button" data-testid="presets-open" onClick={() => { setStartNew(false); setOpen(true); }}>Agents</button>
          {catalog.presets.length === 0 && hidden.length === 0 && <span className="quiet" data-testid="preset-none-yet">No agents saved</span>}
          {/* New agent stays beside the choice once the agent has assistants, so a second one is one click away too. */}
          {(settable || (catalog.presets.length === 0 && hidden.length === 0)) && (
            <>
              <button type="button" className="link-button" data-testid="preset-new-open" disabled={newRefused !== null} title={newRefused ?? undefined}
                onClick={() => { setStartNew(true); setOpen(true); }}>New agent</button>
              <RefusedNote reason={newRefused} />
            </>
          )}
        </>
      )}
      {makeDefault.problem}
      {makeDefault.done !== undefined && <span className="preset-done" role="status" data-testid="preset-default-done" title={makeDefault.done}>{makeDefault.done}</span>}
      {makeDefault.done === undefined && <span className="quiet preset-new-runs" data-testid="preset-new-runs" title={newRuns}>{newRuns}</span>}
      {/* One region stays mounted so the line is announced when its text arrives. */}
      <span className="quiet" role="status" data-testid="preset-version-gone">{presets.versionGone}</span>
      {open && <SheetOutsideForms><LazyPresetSheet entryId={entryId} entryName={entryName} startNew={startNew} close={() => setOpen(false)} /></SheetOutsideForms>}
    </div>
  );
}

/**
 * The assistants sheet holds forms, and this picker sits inside the composer's own form in the Graph view. A form inside a form is no
 * form of its own to the browser: Save would submit the page natively, which the page's policy (form-action 'none') blocks without a
 * word. The sheet is drawn on the page body instead, and what is typed or submitted in it stays in it: the composer's key and submit
 * handlers (Cmd+Enter runs the agent, Enter in a box submits) are not told about it.
 */
export function SheetOutsideForms({ children }: { readonly children: ReactElement }): ReactElement {
  return createPortal(
    <div style={{ display: "contents" }} onKeyDown={(event) => event.stopPropagation()} onSubmit={(event) => event.stopPropagation()}>{children}</div>,
    document.body
  );
}
