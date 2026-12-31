// In-product Help, quickstart orientation, glossary and keyboard shortcuts sheet.
// Opened from the persistent Header Help button or by pressing `?` anywhere in Studio.

import { useRef, useState, type ReactElement } from "react";
import { SheetClose } from "./chunk-frame.js";
import { HOME_SHORTCUTS, STUDIO_GLOSSARY, STUDIO_GUIDE_URL } from "./help-content.js";
import { shortcutsIn, type Workspace } from "./useEntryKeys.js";
import { useModalFocus } from "./useModalFocus.js";
import { TelemetryToggle } from "../telemetry/TelemetryToggle.js";
import { RetentionNote } from "../runs/RetentionNote.js";

/** The view under the sheet, from the page itself. Home, Runs and Projects are none: there the list is the whole one. */
function viewShown(): Workspace {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return "graph";
  if (document.querySelector('[data-testid="chat-view"]') !== null) return "chat";
  if (document.querySelector('[data-testid="bridge-chat"]') !== null) return "messages";
  return document.querySelector('[data-testid="entry-view"][data-entry-kind]') !== null ? "tree" : "graph";
}
const VIEW_NOTE: Readonly<Record<Workspace, string | undefined>> = {
  graph: undefined, chat: "These work in Chat. An agent's Graph has more.", messages: "These work in Chat. An agent's Graph has more.", tree: "These work on this page. An agent's Graph has more."
};

export function HelpSheet({ close }: { readonly close: () => void }): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button");
  const [workspace] = useState(viewShown);
  const note = VIEW_NOTE[workspace];
  return (
    <div className="sheet-backdrop" onClick={close} data-testid="help-sheet-backdrop">
      <div
        ref={root}
        className="sheet help-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-sheet-title"
        data-testid="help-sheet"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="sheet-head">
          <h2 id="help-sheet-title" className="panel-title">Omega Studio help</h2>
          <SheetClose label="Close" testId="help-sheet-close" close={close} />
        </header>
        <div className="help-sheet-body">
          <p className="muted">
            Run, inspect and debug local agents step by step. Ask any agent from Home to start a chat, switch to Graph to
            set pause points (⏸) or edit step outputs, and fork from any checkpoint.
          </p>
          <p className="help-sheet-guide">
            <a
              href={STUDIO_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="button"
              data-variant="secondary"
              data-testid="help-guide-link"
            >
              Read the Studio guide
            </a>
          </p>
          <h3 className="help-section-title">Key concepts</h3>
          <dl className="shortcuts help-glossary" data-testid="help-glossary">
            {STUDIO_GLOSSARY.map(([term, detail]) => (
              <div key={term} className="shortcut"><dt>{term}</dt><dd>{detail}</dd></div>
            ))}
          </dl>
          <RetentionNote of="runs" setting className="muted" />
          <h3 className="help-section-title">Home shortcuts</h3>
          <dl className="shortcuts" data-testid="help-home-shortcuts">
            {HOME_SHORTCUTS.map(([keys, action]) => (
              <div key={keys} className="shortcut"><dt><kbd>{keys}</kbd></dt><dd>{action}</dd></div>
            ))}
          </dl>
          <h3 className="help-section-title">Workspace shortcuts</h3>
          {note !== undefined && <p className="quiet" data-testid="help-view-note">{note}</p>}
          <dl className="shortcuts" data-testid="help-entry-shortcuts">
            {shortcutsIn(workspace).map(([keys, action]) => (
              <div key={keys} className="shortcut"><dt><kbd>{keys}</kbd></dt><dd>{action}</dd></div>
            ))}
          </dl>
          <TelemetryToggle />
        </div>
      </div>
    </div>
  );
}
