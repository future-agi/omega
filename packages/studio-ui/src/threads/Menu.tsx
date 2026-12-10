// A ⋯ menu in the conversations rail (the rail's own and each conversation's): one concern. It takes focus on its first item, moves
// with the arrow keys (wrapping) and Home and End, as every ⋯ menu on the page does (app/menu-keys.ts), and closes on Esc (from an
// item, or from its ⋯) with focus back on the ⋯, or on a click away. One menu is open at a time: opening another (from the mouse or
// the keyboard) closes this one. A refused item is off with its reason on its own line under the label (menu-refused, refused-note:
// theme/studio.css, the one refusal style Run actions and Make default share); it stays in the keys' round, so its reason is read.

import { useEffect, useRef, type KeyboardEvent, type ReactElement, type RefObject } from "react";
import { useMenuPlace } from "./menu-place.js";

/** `refused`: the caller's list refuses the action (caller-may.ts); `unavailable`: off for another reason. Either is said under the label. */
export interface MenuItem { readonly label: string; readonly testId: string; readonly act: () => void; readonly unavailable?: string | undefined; readonly refused?: string | null }

// The open menu's close, so the next one to open closes it first.
let closeOpen: (() => void) | undefined;

export function Menu({ items, close, back, capAbove }: {
  readonly items: readonly MenuItem[];
  readonly close: () => void;
  /** The ⋯ that opened the menu: Esc puts focus back on it. */
  readonly back: RefObject<HTMLButtonElement | null>;
  /** Caps an upward menu to the room above its ⋯ when neither side fits whole. */
  readonly capAbove?: boolean | undefined;
}): ReactElement {
  const list = useRef<HTMLDivElement>(null);
  // Whole inside the window, above the list's scroll box (menu-place.ts).
  useMenuPlace(list, back, true, capAbove === true ? { capAbove: true } : undefined);
  const closing = useRef(close);
  closing.current = close;
  useEffect(() => {
    const mine = () => closing.current();
    closeOpen?.();
    closeOpen = mine;
    list.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const away = (event: MouseEvent) => { if (!list.current?.parentElement?.contains(event.target as Node)) closing.current(); };
    // Esc with focus still on the ⋯ (opened by a click that kept focus there) closes it as Esc in the menu does.
    const escOnTrigger = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && back.current !== null && event.target === back.current) { event.preventDefault(); closing.current(); }
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", escOnTrigger);
    return () => {
      if (closeOpen === mine) closeOpen = undefined;
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", escOnTrigger);
    };
  }, [back]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); back.current?.focus(); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : event.key === "ArrowDown" ? (at + 1) % buttons.length : (at <= 0 ? buttons.length : at) - 1;
    buttons[next]?.focus();
  };
  return (
    <div ref={list} className="menu" role="menu" onKeyDown={onKeyDown}>
      {items.map((item) => {
        const off = item.refused ?? item.unavailable;
        return (
          <button key={item.testId} type="button" role="menuitem" className={off === undefined || off === null ? "menu-item" : "menu-item menu-refused"} data-testid={item.testId}
            aria-disabled={off === undefined || off === null ? undefined : true} title={off ?? undefined}
            onClick={() => { if (off === undefined || off === null) { close(); item.act(); } }}>
            {item.label}{off !== undefined && off !== null && <span className="quiet refused-note">{off}</span>}
          </button>
        );
      })}
    </div>
  );
}
