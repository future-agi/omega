// `Chat | Graph` for an agent entry (UX spec §4.13; `g` does the same): two quiet segments, the current one
// pressed. Neither is a filled button, so the screen's one primary action stays its own.

import type { ReactElement } from "react";

export function ModeToggle({ mode, onToggle }: { readonly mode: "chat" | "graph"; readonly onToggle: () => void }): ReactElement {
  return (
    <div className="mode-toggle" role="group" aria-label="Chat or graph ( g )" data-testid="mode-toggle" data-mode={mode}>
      {(["chat", "graph"] as const).map((item) => (
        <button key={item} type="button" className="mode-segment" aria-pressed={mode === item} data-testid={`mode-${item}`}
          aria-keyshortcuts="g" onClick={() => { if (mode !== item) onToggle(); }}>
          {item === "chat" ? "Chat" : "Graph"}
        </button>
      ))}
    </div>
  );
}
