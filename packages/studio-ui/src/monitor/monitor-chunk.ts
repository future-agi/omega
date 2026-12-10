// The Monitor sheet as a separate chunk: the sheet, its charts, table, controls and model load only when Monitor opens,
// so the header's Monitor button is the only part of the Monitor that the page's first load carries.

import { lazyRouteChunk } from "../app/lazy-chunk.js";

export const MonitorSheet = lazyRouteChunk<{ readonly close: () => void; readonly narrow?: boolean }>(
  () => import("./MonitorSheet.js").then((m) => m.MonitorSheet),
  { label: "Monitor", Shell: () => null }
);
