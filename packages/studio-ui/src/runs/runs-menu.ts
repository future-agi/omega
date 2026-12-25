// The Runs sheet's registrations (app/registry.ts): its drawer and its ⋯ menu item. The sheet's code (RunsSheet.tsx) is
// a separate chunk (app/lazy-chunk.ts) that opens in the frame its shell shows (runs-frame.tsx), the way the Evaluators
// sheet loads its own, so the page's initial load stays in budget.

import type { DrawerRegistration, MenuItemRegistration } from "../app/registry.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import { RunsShell } from "./runs-frame.js";

/** The Runs sheet (RunsSheet.tsx), loaded when it is first opened. */
export const RunsSheet = lazyChunk<Parameters<typeof import("./RunsSheet.js").RunsSheet>[0]>(
  (retry) => importChunk(retry, "runssheet", () => import("./RunsSheet.js")).then((module) => module.RunsSheet), { label: "Runs", whenShown: true, Shell: RunsShell });

export const runsDrawer: DrawerRegistration = { id: "runs", label: "Runs", Drawer: RunsSheet };
export const runsMenuItem: MenuItemRegistration = { id: "runs", label: "Runs…", viewOnly: true, available: () => true, select: (context) => context.openDrawer("runs") };
