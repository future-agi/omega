// Memory's and the keyed store's registrations (app/registry.ts): their drawers and ⋯ menu items. The drawers' code
// (MemoryDrawer.tsx, KeyedStoreSheet.tsx) is a separate chunk each (app/lazy-chunk.ts) that opens in the frame its
// shell shows (memory-frame.tsx).

import type { DrawerProps, DrawerRegistration, MenuItemRegistration } from "../app/registry.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import { KeyedStoreShell, MemoryShell } from "./memory-frame.js";

const MemoryDrawer = lazyChunk<DrawerProps>((retry) => importChunk(retry, "memorydrawer", () => import("./MemoryDrawer.js")).then((module) => module.MemoryDrawer), { label: "Memory", whenShown: true, Shell: MemoryShell });

/** The keyed store sheet (KeyedStoreSheet.tsx), also opened from the workspace's ⋯ (app/workspace-actions.tsx). */
export const KeyedStoreSheet = lazyChunk<Pick<DrawerProps, "close">>((retry) => importChunk(retry, "keyedstoresheet", () => import("./KeyedStoreSheet.js")).then((module) => module.KeyedStoreSheet), { label: "Keyed store", whenShown: true, Shell: KeyedStoreShell }, { takeFocus: true });

export const memoryDrawer: DrawerRegistration = { id: "memory", label: "Memory", Drawer: MemoryDrawer };
export const memoryMenuItem: MenuItemRegistration = {
  id: "memory", label: "Memory", viewOnly: true, available: (run) => run !== undefined, select: (context) => context.openDrawer("memory")
};

export const keyedStoreDrawer: DrawerRegistration = { id: "keyed-store", label: "Keyed store", Drawer: KeyedStoreSheet };
export const keyedStoreMenuItem: MenuItemRegistration = { id: "keyed-store", label: "Keyed store…", viewOnly: true, available: () => true, select: (context) => context.openDrawer("keyed-store") };
