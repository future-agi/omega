// The Monitor sheet as a separate chunk: the sheet, its charts, table, controls and model load only when Monitor opens,
// so the header's Monitor button is the only part of the Monitor that the page's first load carries. While the chunk is on its
// way the sheet's frame says so; when it does not load the frame says that, tries again by itself, and offers Try again and Close.

import { createElement } from "react";
import { HeaderSheetShell } from "../app/chunk-frame.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";

export const MonitorSheet = lazyChunk<{ readonly close: () => void; readonly narrow?: boolean }>(
  (retry) => importChunk(retry, "monitorsheet", () => import("./MonitorSheet.js")).then((m) => m.MonitorSheet),
  { label: "Monitor", whenShown: true, Shell: ({ close, failed, retry }) => createElement(HeaderSheetShell,
    { close, failed, retry, titleId: "monitor-title", title: "Monitor", label: "Monitor", loading: "Loading Monitor…" }) }
);
