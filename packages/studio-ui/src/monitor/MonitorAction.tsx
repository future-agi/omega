// The header's Monitor button opens the sheet when the server lists run analytics. On a phone it shows the chart icon
// beside its label. It is in the page's first load, so it reaches the sheet only through its lazy chunk and asks whether the page is
// phone-width (under 600 px, where studio.css calls it narrow; wide where there is no matchMedia, as in Node tests):
// the sheet lays itself out in JavaScript from that answer, since its chunk ships no CSS.

import { useState, useSyncExternalStore, type ReactElement } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";
import { Icon } from "../icons/icons.js";
import { MonitorSheet } from "./monitor-chunk.js";

const phone = () => typeof window === "undefined" || typeof window.matchMedia !== "function" ? undefined : window.matchMedia("(max-width: 599px)");
const follow = (changed: () => void) => { const media = phone(); media?.addEventListener("change", changed); return () => media?.removeEventListener("change", changed); };
const narrowNow = () => phone()?.matches === true;

export function MonitorAction(): ReactElement | null {
  const { connection } = useConnection();
  const [open, setOpen] = useState(false);
  const narrow = useSyncExternalStore(follow, narrowNow, narrowNow);
  if (connection.info?.capabilities?.includes("run-analytics") !== true) return null;
  return <>
    <button type="button" className="button" data-variant="secondary" data-testid="monitor-open"
      style={{ paddingInline: narrow ? 4 : undefined }} onClick={() => setOpen(true)}>{narrow && <Icon name="chart" />}Monitor</button>
    {open && <MonitorSheet close={() => setOpen(false)} narrow={narrow} />}
  </>;
}
