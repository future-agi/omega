// The assistants sheet (STUDIO-10X §6.11; LangGraph's "Manage assistants", local): the graph's own assistant and the
// saved ones, one chosen at a time for the next turns (the composer says which, in the same words as the line at the top of the
// sheet: newRunsWords). A row in the list only shows that assistant; "Use for next run" in its detail is what picks it. The shown
// assistant's detail and actions come first: its versions (activate one to roll back, see what each changed), Edit (the next version), Make default,
// Copy as JSON and Delete; the graph's own assistant shows what the source gives each agent. It takes focus, gives it
// back when closed, and Esc closes it. "Find in every agent" searches the saved assistants of the whole project by name
// or tag, below the detail, reading nothing until asked.

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { Icon } from "../icons/icons.js";
import { PresetDetail } from "./PresetDetail.js";
import { PresetEditor } from "./PresetEditor.js";
import { knownAgentName } from "../story/agent-name.js";
import { implicitLabel, newRunsWords } from "./assistant-words.js";
import { PresetSearch } from "./PresetSearch.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import type { HiddenPreset } from "./preset-reduced.js";
import { TeamBlock } from "./TeamBlock.js";
import { usePresets } from "./usePresets.js";

export const HIDDEN_REASON = "You can see only this agent's name, so you can't run with it. The operator or a project admin can give you access to its details.";

export function PresetSheet({ entryId, entryName, graph, close, startNew = false }: {
  readonly entryId: string;
  /** The entry's display name as the opener shows it, so the graph's own assistant is named the same in the bar and here. */
  readonly entryName?: string | undefined; readonly graph?: StudioGraphDocument | undefined; readonly close: () => void;
  /** Opens on the new-assistant form. */
  readonly startNew?: boolean;
}): ReactElement {
  const presets = usePresets(entryId);
  const { gate } = useConnection();
  const served = gate.kind === "ready" && gate.info.server.name === "omega serve";
  // New agent is off, with the reason, for a caller the server's list refuses creating assistants; it does not open on the form either.
  const newRefused = useCallerRefusal("assistants:create");
  // Whether the server named this caller's list at all: only without one is it unknown whether creating is allowed.
  const listed = gate.kind === "ready" && gate.info.caller?.may !== undefined;
  const [mode, setMode] = useState<"view" | "new" | "edit">(startNew && newRefused === null ? "new" : "view");
  const [peeking, setPeeking] = useState<HiddenPreset | undefined>();
  // The assistant shown in the detail (null: the graph's own); undefined shows the next run's pick. Showing one never picks it.
  const [shownId, setShownId] = useState<string | null | undefined>();
  // The id of an assistant this person just saved: if the next read of the list does not hold it, they are told why.
  const [saved, setSaved] = useState<string | undefined>();
  const heading = useRef<HTMLHeadingElement>(null);
  // A save brings the column back to its top, with the saved assistant's heading and actions in view.
  const [savedCount, setSavedCount] = useState(0);
  const [deleted, setDeleted] = useState<string | undefined>();
  useEffect(() => {
    if (savedCount === 0) return;
    const main = heading.current?.closest(".preset-sheet")?.querySelector<HTMLElement>(".preset-main");
    main?.scrollTo?.({ top: 0 });
    main?.querySelector<HTMLElement>(".preset-detail .section-title")?.scrollIntoView?.({ block: "nearest" });
  }, [savedCount]);
  const view = (id?: string) => { if (id !== undefined) setSavedCount((count) => count + 1); setMode("view"); };
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    heading.current?.focus();
    return () => previous?.focus();
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (mode === "view") close(); else setMode("view");
  };
  const catalog = presets.catalog;
  const hidden = presets.hidden ?? [];
  const chosen = presets.chosen;
  const name = entryName ?? knownAgentName(entryId);
  const shown = shownId === undefined ? chosen : shownId === null ? null : catalog?.presets.find((preset) => preset.id === shownId) ?? chosen;
  const show = (id: string | null) => { setShownId(id); setPeeking(undefined); setDeleted(undefined); setMode("view"); };
  const pick = (id: string | null) => { presets.choose(id); setShownId(undefined); };
  const savedOutOfView = served && saved !== undefined && catalog !== undefined
    && !catalog.presets.some((preset) => preset.id === saved) && !hidden.some((preset) => preset.id === saved);
  const defaultId = catalog !== undefined && catalog.presets.some((preset) => preset.id === catalog.defaultPresetId) ? catalog.defaultPresetId : null;
  return (
    <div className="sheet-backdrop" onClick={close}>
      <div className="sheet preset-sheet" role="dialog" aria-modal="true" aria-labelledby="preset-sheet-title" data-testid="preset-sheet"
        onClick={(event) => event.stopPropagation()} onKeyDown={onKeyDown}>
        <header className="preset-sheet-head">
          <div>
            <h2 id="preset-sheet-title" className="sheet-title" tabIndex={-1} ref={heading}>Agents</h2>
            <p className="sheet-text">Run this graph with another agent. Its code stays as it is.</p>
            {catalog !== undefined && <p className="quiet preset-note" role="status" data-testid="preset-sheet-new-runs">{newRunsWords(entryId, catalog, chosen, name)}</p>}
          </div>
          <button type="button" className="icon-button" aria-label="Close agents" onClick={close} data-testid="preset-sheet-close">
            <Icon name="cross" />
          </button>
        </header>
        {catalog === undefined
          ? <p className="muted">{presets.problem ?? "Loading…"}</p>
          : (
            <div className="preset-sheet-body">
              <div className="preset-side">
                <div className="preset-new-row">
                  <div className="refused-control">
                    <button type="button" className="button" data-variant="secondary" data-testid="preset-new" disabled={mode === "new" || newRefused !== null}
                      data-refused={newRefused === null ? undefined : true} title={newRefused ?? undefined} onClick={() => { setDeleted(undefined); setMode("new"); }}>New agent</button>
                    <RefusedNote reason={newRefused} className="refused-line" />
                  </div>
                </div>
                <ul className="preset-list" aria-label="Agents">
                  <PresetRow label={implicitLabel(entryId, defaultId === null, name)} detail={`The graph as written${chosen === null ? " · next run" : ""}`} current={shown === null}
                    onChoose={() => show(null)} />
                  {catalog.presets.map((preset) => (
                    <PresetRow key={preset.id} label={preset.name} detail={`v${preset.activeVersion}${preset.default ? " · default" : ""}${chosen?.id !== preset.id ? "" : presets.version === null ? " · next run" : ` · next run v${presets.version} (pinned)`}`}
                      current={shown?.id === preset.id} presetId={preset.id} onChoose={() => show(preset.id)} />
                  ))}
                  {hidden.map((preset) => (
                    <li key={preset.id}>
                      <button type="button" className="preset-row preset-row-hidden" data-testid="preset-row-hidden" data-preset-id={preset.id}
                        aria-pressed={peeking?.id === preset.id} onClick={() => setPeeking(preset)}>
                        <span className="preset-row-name">{preset.name}</span>
                        <span className="quiet preset-row-detail">Name only</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="preset-main">
                {deleted !== undefined && <p className="quiet preset-note" role="status" data-testid="preset-deleted">Deleted {deleted}.</p>}
                {/* How to make one, as the caller's list decides: allowed, plainly; refused, nothing more (New agent carries its reason
                    on the line under it); only where the server named no list, the hedge that this server may refuse. */}
                {served && catalog.presets.length === 0 && hidden.length === 0 && !savedOutOfView && (
                  <p className="quiet preset-note" role="status" data-testid="preset-none-visible">
                    No saved agents in your view. A saved agent runs this graph with other instructions, tools or a different model, and its code stays as it is.
                    {newRefused !== null ? null : listed ? " Create one with New agent below."
                      : " Create one with New agent below; if this server refuses, a project admin can give you permission to create agents."}
                  </p>
                )}
                {!served && catalog.presets.length === 0 && hidden.length === 0 && (
                  <p className="quiet preset-note" role="status" data-testid="preset-none">
                    No agents saved. A saved agent runs this graph with other instructions, tools or a different model, and its code stays as it is. Choose New agent to make one.
                  </p>
                )}
                {savedOutOfView && (
                  <p className="quiet preset-note" role="status" data-testid="preset-saved-hidden">
                    Saved. It isn't in your view because this server's access rules show you only the agents your sign-in may read, and they do not include this one. A project admin can give you access to it.
                  </p>
                )}
                {peeking !== undefined && (
                  <section className="preset-hidden-panel" role="status" data-testid="preset-hidden-panel" data-preset-id={peeking.id}>
                    <h3 className="section-title">{peeking.name}</h3>
                    <p className="muted" data-testid="preset-hidden-reason">{HIDDEN_REASON}</p>
                    <div className="sheet-actions">
                      <button type="button" className="link-button" onClick={() => setPeeking(undefined)}>Close</button>
                    </div>
                  </section>
                )}
                {catalog.options.problems.map((problem) => (
                  <p key={problem} className="quiet preset-note" data-testid="preset-declaration-problem">{problem}</p>
                ))}
                {mode === "new" && (
                  <PresetEditor entryId={entryId} entryName={name} options={catalog.options} graph={graph} done={(id) => { if (id !== undefined) { pick(id); setSaved(id); } view(id); }} />
                )}
                {mode === "edit" && shown !== null && (
                  <PresetEditor entryId={entryId} options={catalog.options} graph={graph} preset={shown} done={view} />
                )}
                {mode === "view" && (
                  <PresetDetail entryId={entryId} entryName={name} preset={shown} choose={pick} options={catalog.options} graph={graph} onEdit={() => { setDeleted(undefined); setMode("edit"); }} onDeleted={setDeleted} />
                )}
                <TeamBlock entryId={entryId} />
                <PresetSearch entryId={entryId} close={close} onChoose={(id) => { pick(id); setMode("view"); }} />
              </div>
            </div>
          )}
      </div>
    </div>
  );
}

function PresetRow({ label, detail, current, presetId, onChoose }: {
  readonly label: string; readonly detail: string; readonly current: boolean; readonly presetId?: string; readonly onChoose: () => void;
}): ReactElement {
  return (
    <li>
      <button type="button" className="preset-row" aria-pressed={current} onClick={onChoose} data-testid="preset-row" data-preset-id={presetId ?? ""}>
        <span className="preset-row-name">{label}</span>
        <span className="quiet preset-row-detail">{detail}</span>
      </button>
    </li>
  );
}
