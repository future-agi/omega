// The chat bar's Run settings: one labelled group holding the three choices for the next message, each with its visible label:
// Assistant (PresetPicker), Model (ModelPicker) and Project (ChatProject, shown with no projects too, where it says how to make one).
// Below 600 px the group is one summary row ("<project> · <assistant> · <model>") that opens the full controls as a sheet over
// the bottom of the screen (presets.css) above a dimmed backdrop: Done, Escape or a tap on the backdrop closes it and gives focus back
// to the summary row. On a phone the chat passes `more` (what the reply on screen ran with and the reasoning effort; where it was
// recorded shows in the chat under the transcript): it sits in the sheet under the three choices, so the chat bar stays two rows. A chosen assistant that lacks a required context value says so here; Send says it too.

import { useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { ChatProject } from "../projects/ChatProject.js";
import { assistantModel, ownLabel } from "./assistant-words.js";
import { ModelPicker } from "./ModelPicker.js";
import { PresetPicker } from "./PresetPicker.js";
import { chosenMissing } from "./required-context.js";
import { useModelChoice } from "./useModelChoice.js";
import { usePresets } from "./usePresets.js";
import "./presets.css";

export interface RunSettingsBarProps {
  readonly entryId: string;
  /** The entry's display name ("Support"). */
  readonly entryName: string;
  /** The conversation the model choice can be kept for. */
  readonly threadId: string | undefined;
  /** The tracing project the next messages go to ("" for none). */
  readonly project: string;
  readonly onProject: (name: string) => void;
  /** Shown in the sheet under the three choices (a phone's "Ran with …" and reasoning effort). */
  readonly more?: ReactNode;
}

export function RunSettingsBar({ entryId, entryName, threadId, project, onProject, more }: RunSettingsBarProps): ReactElement {
  const presets = usePresets(entryId);
  const model = useModelChoice(entryId);
  const [open, setOpen] = useState(false);
  const summaryButton = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); summaryButton.current?.focus(); };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open || event.key !== "Escape") return;
    event.preventDefault(); event.stopPropagation(); close();
  };
  const chosen = presets.chosen ?? null;
  const missing = chosenMissing(presets);
  // The project leads, so a phone's one-line cut takes the model, not where the next runs go.
  // A pinned version is its own part, which the phone's one-line cut does not shrink (chat.css), so "v1 (pinned)" stays on screen.
  const lead = `${project === "" ? "No project" : project} · ${chosen === null ? ownLabel(entryId, entryName) : chosen.name}`;
  const pin = chosen !== null && presets.version !== null ? ` · v${presets.version} (pinned)` : "";
  const tail = ` · ${assistantModel(chosen, presets.version) ?? model.chosen ?? "Default model"}`;
  const summary = `${lead}${pin}${tail}`;
  const controlsId = `run-settings-${entryId}`;
  return (
    <div className={open ? "run-settings-bar run-settings-open" : "run-settings-bar"} role="group" aria-label="Run settings" data-testid="run-settings-bar">
      <button type="button" className="run-settings-summary" data-testid="run-settings-summary" aria-expanded={open} aria-controls={controlsId} ref={summaryButton} title={summary}
        onClick={() => setOpen((value) => !value)}>
        <span className="run-settings-summary-label">Run settings</span>
        <span className="run-settings-summary-text">{lead}</span>{pin !== "" && <span className="run-settings-summary-pin">{pin}</span>}<span className="run-settings-summary-tail">{tail}</span>
      </button>
      {open && <div className="run-settings-backdrop" data-testid="run-settings-backdrop" aria-hidden="true" onClick={close} />}
      <div className="run-settings-controls" id={controlsId} onKeyDown={onKeyDown}>
        <div className="run-settings-sheet-head">
          <span className="run-settings-sheet-title">Run settings</span>
          <button type="button" className="link-button run-settings-close" data-testid="run-settings-close" onClick={close}>Done</button>
        </div>
        <PresetPicker entryId={entryId} entryName={entryName} />
        <ModelPicker entryId={entryId} threadId={threadId} visibleLabel />
        <ChatProject value={project} onChange={onProject} />
        {more !== undefined && <div className="run-settings-more" data-testid="run-settings-more">{more}</div>}
      </div>
      {chosen !== null && missing.length > 0 && (
        <p className="form-problem run-settings-missing" data-testid="run-settings-missing">
          {`${chosen.name} has no ${missing.join(", ")}, which it needs to run. Fill it in under Agents.`}
        </p>
      )}
    </div>
  );
}
