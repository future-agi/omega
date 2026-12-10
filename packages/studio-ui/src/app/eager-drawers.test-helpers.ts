// The drawers app/lazy-drawers.ts loads on demand, registered with their screens already loaded, for tests that
// render synchronously and so cannot wait for a chunk. Used as vi.mock("./lazy-drawers.js", () => import("./eager-drawers.test-helpers.js")).
import { EditStateDrawer } from "../run-options/EditStateDrawer.js";
import { SnippetDrawer } from "../run-options/SnippetSheet.js";
import { MemoryDrawer } from "../memory/MemoryDrawer.js";
import { EventsDrawer } from "../events/EventsDrawer.js";
import type { DrawerRegistration } from "./registry.js";

export const editStateDrawer: DrawerRegistration = { id: "edit-state", label: "Edit state", Drawer: EditStateDrawer };
export const snippetDrawer: DrawerRegistration = { id: "copy-as-code", label: "Copy as code", Drawer: SnippetDrawer };
export const memoryDrawer: DrawerRegistration = { id: "memory", label: "Memory", Drawer: MemoryDrawer };
export const eventsDrawer: DrawerRegistration = { id: "events", label: "Events", Drawer: EventsDrawer };
