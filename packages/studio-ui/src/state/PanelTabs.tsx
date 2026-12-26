// A panel's tabs (at most three, UX spec §0.3): one concern. The arrow keys move between them inside the tab
// list; anywhere on the page `1` `2` `3` pick one and `d` (step panel) flips State and Diff (UX spec §7).
// Shortcuts stay off while typing. The chosen tab is the page's selection, so it lives in the URL.

import { useEffect, useRef, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { keysReach } from "../app/modal-stack.js";
import type { PanelTab } from "../router/routes.js";

export interface PanelTabItem {
  readonly id: PanelTab;
  readonly label: string;
}

export interface PanelTabsProps {
  /** For ids: `step` gives `step-tab-state` and `step-tab-panel`. */
  readonly name: string;
  readonly label: string;
  readonly tabs: readonly PanelTabItem[];
  readonly current: PanelTab;
  readonly select: (tab: PanelTab) => void;
  /** A key that flips between the first two tabs (`d` for State and Diff). */
  readonly toggleKey?: string;
  readonly children: ReactNode;
}

export function PanelTabs({ name, label, tabs, current, select, toggleKey, children }: PanelTabsProps): ReactElement {
  const latest = useRef({ tabs, current, select, toggleKey });
  latest.current = { tabs, current, select, toggleKey };
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || !keysReach(list.current)) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable=true]") != null) return;
      const { tabs: items, current: at, select: choose, toggleKey: flip } = latest.current;
      const digit = /^[1-3]$/.test(event.key) ? items[Number(event.key) - 1] : undefined;
      if (digit !== undefined) { event.preventDefault(); choose(digit.id); return; }
      if (flip !== undefined && event.key === flip && items.length >= 2) {
        event.preventDefault();
        choose(at === items[0]!.id ? items[1]!.id : items[0]!.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const at = tabs.findIndex((tab) => tab.id === current);
    const next = tabs[(at + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
    select(next.id);
    document.getElementById(`${name}-tab-${next.id}`)?.focus();
  };
  return (
    <>
      <div className="tabs" ref={list} role="tablist" aria-label={label} onKeyDown={onKeyDown} data-testid={`${name}-tabs`}>
        {tabs.map((tab) => (
          <button
            key={tab.id} id={`${name}-tab-${tab.id}`} type="button" role="tab" className="tab" aria-selected={tab.id === current}
            aria-controls={`${name}-tab-panel`} tabIndex={tab.id === current ? 0 : -1} onClick={() => select(tab.id)} data-tab={tab.id}
          >{tab.label}</button>
        ))}
      </div>
      <div id={`${name}-tab-panel`} role="tabpanel" aria-labelledby={`${name}-tab-${current}`} className="tab-panel" data-testid={`${name}-tab-panel`}
        data-tab={current}>
        {children}
      </div>
    </>
  );
}
