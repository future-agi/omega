// The thread state history drawer's registration (app/registry.ts). The drawer's code (ThreadHistoryDrawer.tsx) is a
// separate chunk (app/lazy-chunk.ts), loaded after the page's initial load, so the initial load stays in budget.
// While it is held, or when it does not load, it shows its frame, title, a line and a Close (app/chunk-frame.tsx).

import { createElement, useState } from "react";
import type { DrawerProps, DrawerRegistration } from "../app/registry.js";
import { importChunk, lazyChunk, type ChunkShellState } from "../app/lazy-chunk.js";
import { ModalDrawerShell } from "../app/chunk-frame.js";
import { THREAD_HISTORY_FRAME, noteHistoryOpener } from "./thread-history-frame.js";

const ThreadHistoryDrawer = lazyChunk<DrawerProps>((retry) => importChunk(retry, "threadhistorydrawer", () => import("./ThreadHistoryDrawer.js")).then((module) => module.ThreadHistoryDrawer),
  { label: THREAD_HISTORY_FRAME.title, Shell: HistoryShell });

/** The history's frame while its chunk is held: it notes the opener before its Close takes focus. */
function HistoryShell({ close, failed, retry }: DrawerProps & ChunkShellState) {
  useState(noteHistoryOpener);
  return createElement(ModalDrawerShell, { ...THREAD_HISTORY_FRAME, close, failed, retry });
}

export const threadHistoryDrawer: DrawerRegistration = { id: "thread-history", label: THREAD_HISTORY_FRAME.title, Drawer: ThreadHistoryDrawer };
