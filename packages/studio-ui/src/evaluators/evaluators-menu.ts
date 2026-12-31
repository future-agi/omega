// Evaluators' registrations (app/registry.ts): its drawer and its ⋯ menu item. The sheet's code (EvaluatorsSheet.tsx)
// is a separate chunk (app/lazy-chunk.ts) that opens in the frame its shell shows (evaluators-frame.tsx).

import type { DrawerProps, DrawerRegistration, MenuItemRegistration } from "../app/registry.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import { EvaluatorsShell } from "./evaluators-frame.js";

/** The evaluators sheet (EvaluatorsSheet.tsx), also opened from the workspace's ⋯ (app/workspace-actions.tsx). */
export const EvaluatorsSheet = lazyChunk<Pick<DrawerProps, "entryId" | "close"> & { readonly readOnly?: boolean }>(
  (retry) => importChunk(retry, "evaluatorssheet", () => import("./EvaluatorsSheet.js")).then((module) => module.EvaluatorsSheet), { label: "Evaluators", whenShown: true, Shell: EvaluatorsShell });

export const evaluatorsDrawer: DrawerRegistration = { id: "evaluators", label: "Evaluators", Drawer: EvaluatorsSheet };
export const evaluatorsMenuItem: MenuItemRegistration = { id: "evaluators", label: "Evaluators…", viewOnly: true, available: () => true, select: (context) => context.openDrawer("evaluators") };
