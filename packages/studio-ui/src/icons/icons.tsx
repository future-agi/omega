// Inline SVG icons: one concern. Nothing is fetched at run time, so the page works with no network. Icons are
// decorative (aria-hidden) unless given a label; every status icon sits next to its word anyway.

import type { ReactElement } from "react";

export type IconName =
  | "input" | "agent" | "tool" | "decision" | "wait" | "approval" | "output" | "workflow" | "map"
  | "check" | "cross" | "pause" | "hand" | "dot" | "broken" | "stop" | "warning"
  | "expand" | "collapse" | "sun" | "moon" | "monitor" | "back" | "enter" | "arrow" | "copy" | "chevron" | "key" | "menu" | "chart" | "help";

const PATHS: Readonly<Record<IconName, ReactElement>> = {
  input: <path d="M2 8h8M7 5l3 3-3 3M13 3v10" />,
  agent: <><circle cx="8" cy="6" r="3" /><path d="M3 14c.8-2.6 2.7-4 5-4s4.2 1.4 5 4" /></>,
  tool: <path d="M10.5 2.5a3 3 0 0 0-3.9 3.9L2.5 10.5l3 3 4.1-4.1a3 3 0 0 0 3.9-3.9l-1.8 1.8-2-.5-.5-2z" />,
  decision: <path d="M8 2l6 6-6 6-6-6z" />,
  wait: <><circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" /></>,
  approval: <><path d="M3 8.5l3 3 7-7" /><path d="M3 14h10" /></>,
  output: <path d="M3 3v10M6 8h8M11 5l3 3-3 3" />,
  workflow: <><rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9" y="9" width="5" height="5" rx="1" /><path d="M4.5 7v4.5H9" /></>,
  map: <><rect x="2" y="3" width="12" height="3" rx="1" /><rect x="2" y="10" width="12" height="3" rx="1" /></>,
  check: <path d="M3 8.5l3 3 7-7" />,
  cross: <path d="M4 4l8 8M12 4l-8 8" />,
  pause: <path d="M6 3.5v9M10 3.5v9" />,
  hand: <path d="M5 8V4a1 1 0 0 1 2 0v3V3a1 1 0 0 1 2 0v4V4a1 1 0 0 1 2 0v5.5c0 2.5-1.6 4.5-4 4.5-2 0-3.2-1.2-4.2-3L2.5 8.5a1 1 0 0 1 1.6-1.1z" />,
  dot: <circle cx="8" cy="8" r="3.5" fill="currentColor" />,
  broken: <path d="M8 2a6 6 0 0 1 6 6M14 8a6 6 0 0 1-6 6M5 13.2A6 6 0 0 1 2.8 5" />,
  stop: <rect x="4" y="4" width="8" height="8" rx="1.5" />,
  warning: <><path d="M8 2.5l6 11H2z" /><path d="M8 7v3M8 12h.01" /></>,
  expand: <><rect x="2.5" y="2.5" width="11" height="11" rx="2" /><path d="M8 5.5v5M5.5 8h5" /></>,
  collapse: <><rect x="2.5" y="2.5" width="11" height="11" rx="2" /><path d="M5.5 8h5" /></>,
  sun: <><circle cx="8" cy="8" r="3" /><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" /></>,
  moon: <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z" />,
  monitor: <><rect x="2" y="3" width="12" height="8" rx="1" /><path d="M6 14h4M8 11v3" /></>,
  back: <path d="M10 3L5 8l5 5" />,
  enter: <path d="M13 3.5v4a2 2 0 0 1-2 2H3.5M6 6.5l-3 3 3 3" />,
  arrow: <path d="M3 8h10M9 4l4 4-4 4" />,
  copy: <><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" /></>,
  chevron: <path d="M6 4l4 4-4 4" />,
  key: <><circle cx="5.5" cy="10.5" r="2.5" /><path d="M7.4 8.6L13 3M11 5l2 2" /></>,
  menu: <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />,
  chart: <path d="M2.5 2.5v11h11M5 10l2.5-3 2.5 2 3.5-4.5" />,
  help: <><circle cx="8" cy="8" r="6" /><path d="M6.3 6.2a1.9 1.9 0 0 1 3.5.9c0 1.2-1.8 1.5-1.8 2.4M8 12h.01" /></>
};

export interface IconProps {
  readonly name: IconName;
  readonly size?: number;
  /** When given, the icon is announced with this text; otherwise it is hidden from assistive technology. */
  readonly label?: string;
  readonly className?: string;
}

export function Icon({ name, size = 16, label, className }: IconProps): ReactElement {
  const a11y = label === undefined ? { "aria-hidden": true as const } : { role: "img", "aria-label": label };
  return (
    <svg
      className={className === undefined ? "icon" : `icon ${className}`}
      width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5}
      strokeLinecap="round" strokeLinejoin="round" focusable="false" {...a11y}
    >
      {PATHS[name]}
    </svg>
  );
}

/** The Studio mark: the accent square with the map's three blocks (STUDIO-10X §6.2 header). Decorative. */
export function StudioMark({ size = 20 }: { readonly size?: number }): ReactElement {
  return (
    <svg className="studio-mark" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <rect x="1" y="1" width="18" height="18" rx="5" fill="#7857FC" />
      <rect x="5" y="5" width="4.5" height="10" rx="1.4" fill="#fff" />
      <rect x="11" y="5" width="4" height="4.5" rx="1.4" fill="#fff" opacity=".7" />
      <rect x="11" y="10.5" width="4" height="4.5" rx="1.4" fill="#fff" opacity=".45" />
    </svg>
  );
}
