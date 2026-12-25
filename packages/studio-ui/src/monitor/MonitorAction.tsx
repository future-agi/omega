// The header's Monitor button opens the sheet when the server lists run analytics. On a phone it shows the chart icon
// beside its label, or alone where the caller's name shares the row (studio.css), so the project's name keeps its room. It is in the page's first load, so it reaches the sheet only through its lazy chunk and asks whether the page is
// phone-width (under 600 px, where studio.css calls it narrow; wide where there is no matchMedia, as in Node tests):
// the sheet lays itself out in JavaScript from that answer, since its chunk ships no CSS. Inside an agent the button leaves the row
// (studio.css) for the header's Deploy menu or the phone's ☰ list, whose Monitor item opens the sheet through header-actions.ts.

import { useCallback, useState, useSyncExternalStore, type ReactElement } from "react";
import { useOpenedFromPopover } from "../app/header-actions.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { Icon } from "../icons/icons.js";
import { MonitorSheet } from "./monitor-chunk.js";

const phone = () => typeof window === "undefined" || typeof window.matchMedia !== "function" ? undefined : window.matchMedia("(max-width: 599px)");
const follow = (changed: () => void) => { const media = phone(); media?.addEventListener("change", changed); return () => media?.removeEventListener("change", changed); };
const narrowNow = () => phone()?.matches === true;

export function MonitorAction(): ReactElement | null {
  const { connection } = useConnection();
  const [open, setOpen] = useState(false);
  useOpenedFromPopover("monitor", useCallback(() => setOpen(true), []));
  const narrow = useSyncExternalStore(follow, narrowNow, narrowNow);
  if (connection.info?.capabilities?.includes("run-analytics") !== true) return null;
  return <>
    <button type="button" className="button header-monitor" data-variant="secondary" data-testid="monitor-open" title={narrow ? "Monitor" : undefined}
      style={{ paddingInline: narrow ? 4 : undefined }} onClick={() => setOpen(true)}>{narrow && <Icon name="chart" />}<span className="header-monitor-word">Monitor</span></button>
    {open && <MonitorSheet close={() => setOpen(false)} narrow={narrow} />}
  </>;
}
