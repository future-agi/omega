// The run record's registrations (app/registry.ts): its drawer and its ⋯ menu item, there once a run is selected.
// A decision's run record link opens the same drawer on that decision's entry (interrupts/drawer-events.ts).
// Its view is a separate chunk (app/lazy-chunk.ts).

import { createElement } from "react";
import { DrawerChunkShell } from "../app/chunk-frame.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import type { DrawerProps, DrawerRegistration, MenuItemRegistration } from "../app/registry.js";

const label = "Run record";
const Drawer = lazyChunk<DrawerProps>((retry) => importChunk(retry, "auditdrawer", () => import("./AuditDrawer.js")).then((module) => module.AuditDrawer),
  { label, whenShown: true, Shell: ({ close, failed, retry }) => createElement(DrawerChunkShell, { title: label, close, failed, retry }) });

export const auditDrawer: DrawerRegistration = { id: "audit", label, Drawer };

export const auditMenuItem: MenuItemRegistration = {
  id: "audit", label: "Run record", viewOnly: true, available: (run) => run !== undefined, select: (context) => context.openDrawer("audit")
};
