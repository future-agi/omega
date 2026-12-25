// The chat's ⋯ menu (UX spec §0.6, §4.13): advanced things one click away. While a reply is shown it offers
// Subagents first (the reply's run's sessions, in the Subagents drawer; "Subagents · 1 running" while some run, on one
// line with its key: chat.css), then "Show tool calls", a checkbox item that
// shows each reply's tool calls inline as collapsed rows, then History (the chat's checkpoints, opened beside its map in
// the Graph view, as the map's History choice opens them), then Program output (what the project printed). Below 600 px the chat bar is two rows: "Show more
// choices" (a checkbox item) shows the reasoning effort on a row under them. It is a WAI-ARIA menu button (app/menu-keys.ts): opening it
// focuses an item, the arrows, Home and End move, Esc and choosing an item give focus back to ⋯.

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { focusMenuItem, moveInMenu } from "../app/menu-keys.js";
import { OUTPUT_LABEL } from "../output/output-menu.js";
import { SUBAGENTS_SHORTCUT } from "../subagents/subagent-keys.js";
import { subagentsMenuLabel } from "../subagents/subagents-menu.js";
import { useMenuPlace } from "../threads/menu-place.js";

export interface ChatMenuProps {
  readonly showTools: boolean;
  readonly toggleTools: () => void;
  /** Opens the Subagents drawer for the reply shown; absent while no reply is shown. */
  readonly onSubagents?: (() => void) | undefined;
  /** How many subagents run: the item reads "Subagents · 1 running". */
  readonly subagentsRunning?: number | undefined;
  /** Opens the chat's checkpoint History (in its Graph view, beside the map); absent while the chat has no turn. */
  readonly onHistory?: (() => void) | undefined;
  /** Opens what the program printed; absent where the server keeps none. */
  readonly onOutput?: (() => void) | undefined;
  /** Below 600 px: whether the more choices row shows, and its switch; absent where they sit in the bar. */
  readonly runSettings?: { readonly shown: boolean; readonly toggle: () => void } | undefined;
}

export function ChatMenu({ showTools, toggleTools, onSubagents, subagentsRunning = 0, onHistory, onOutput, runSettings }: ChatMenuProps): ReactElement {
  const [open, setOpen] = useState(false);
  const [landing, setLanding] = useState<"first" | "last">("first");
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // The rail's menus' one place rule: whole inside the window, above any scroll box (threads/menu-place.ts).
  useMenuPlace(list, button, open);
  useEffect(() => {
    if (!open) return;
    focusMenuItem(list.current, landing);
    const away = (event: MouseEvent) => { if (!wrap.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, [open, landing]);
  const openAt = (where: "first" | "last") => { setLanding(where); setOpen(true); };
  const choose = (what: () => void) => { setOpen(false); button.current?.focus(); what(); };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
      return;
    }
    if (event.target === button.current) {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      if (open) focusMenuItem(list.current, event.key === "ArrowDown" ? "first" : "last");
      else openAt(event.key === "ArrowDown" ? "first" : "last");
      return;
    }
    if (event.key === "Tab") { setOpen(false); return; }
    if (open && moveInMenu(list.current, event.key)) event.preventDefault();
  };
  return (
    <div className="thread-menu-wrap chat-menu" ref={wrap} onKeyDown={onKeyDown}>
      <button type="button" className="icon-button" aria-haspopup="menu" aria-expanded={open} aria-label="More" title="More" ref={button}
        onClick={() => { if (open) setOpen(false); else openAt("first"); }} data-testid="chat-menu">
        <span aria-hidden="true">⋯</span>
      </button>
      {open && (
        <div className="menu" role="menu" aria-label="More" ref={list}>
          {onSubagents !== undefined && (
            <button type="button" role="menuitem" className="menu-item menu-item-nowrap" data-testid="chat-subagents"
              aria-keyshortcuts={SUBAGENTS_SHORTCUT} onClick={() => choose(onSubagents)}>{subagentsMenuLabel(subagentsRunning)} <kbd aria-hidden="true">{SUBAGENTS_SHORTCUT}</kbd></button>
          )}
          <button type="button" role="menuitemcheckbox" aria-checked={showTools} className="menu-item" data-testid="chat-tool-calls-toggle"
            onClick={() => choose(toggleTools)}>
            {showTools ? "Hide tool calls" : "Show tool calls"}
          </button>
          {onHistory !== undefined && (
            <button type="button" role="menuitem" className="menu-item" data-testid="chat-history" onClick={() => choose(onHistory)}>History</button>
          )}
          {onOutput !== undefined && (
            <button type="button" role="menuitem" className="menu-item" data-testid="chat-output" onClick={() => choose(onOutput)}>{OUTPUT_LABEL}</button>
          )}
          {runSettings !== undefined && (
            <button type="button" role="menuitemcheckbox" aria-checked={runSettings.shown} className="menu-item" data-testid="chat-run-settings"
              onClick={() => choose(runSettings.toggle)}>
              {runSettings.shown ? "Hide more choices" : "Show more choices"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
