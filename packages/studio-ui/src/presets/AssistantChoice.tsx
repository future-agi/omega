// The assistant choice beside Run in the composer: the entry's own assistant and its saved assistants (never models: those are chosen in
// Run settings), Make default (drawn disabled, with its reason, on the default), and Assistants, which opens the sheet that edits them.
// The choice is kept in this browser by usePresets, so a reload shows it again.

import { useState, type ReactElement } from "react";
import { assistantOption, implicitLabel } from "./assistant-words.js";
import { LazyPresetSheet } from "./LazyPresetSheet.js";
import { SheetOutsideForms } from "./PresetPicker.js";
import { useMakeDefault } from "./useMakeDefault.js";
import { usePresets } from "./usePresets.js";
import "./presets.css";

export function AssistantChoice({ entryId, entryName }: { readonly entryId: string; readonly entryName?: string | undefined }): ReactElement | null {
  const presets = usePresets(entryId);
  const makeDefault = useMakeDefault(entryId, entryName, presets);
  const [open, setOpen] = useState(false);
  const catalog = presets.catalog;
  if (catalog === undefined || catalog.presets.length === 0) return null;
  const id = `assistant-choice-${entryId}`;
  const defaultId = catalog.presets.some((preset) => preset.id === catalog.defaultPresetId) ? catalog.defaultPresetId : null;
  return (
    <div className="preset-picker assistant-choice" data-testid="assistant-choice">
      <label className="preset-label" htmlFor={id}>Agent</label>
      <select id={id} className="preset-select" data-testid="assistant-select" value={presets.chosen?.id ?? ""}
        onChange={(event) => { makeDefault.clear(); presets.choose(event.target.value === "" ? null : event.target.value); }}>
        <option value="">{implicitLabel(entryId, defaultId === null, entryName)}</option>
        {catalog.presets.map((preset) => (
          <option key={preset.id} value={preset.id}>{assistantOption(preset, presets.chosen?.id === preset.id ? presets.version : null)}</option>
        ))}
      </select>
      {makeDefault.button}
      <button type="button" className="link-button" data-testid="presets-open" onClick={() => setOpen(true)}>Agents</button>
      {makeDefault.problem}
      {makeDefault.done !== undefined && <span className="preset-done" role="status" data-testid="preset-default-done" title={makeDefault.done}>{makeDefault.done}</span>}
      {open && <SheetOutsideForms><LazyPresetSheet entryId={entryId} entryName={entryName} close={() => setOpen(false)} /></SheetOutsideForms>}
    </div>
  );
}
