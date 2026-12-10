// The Events drawer's registrations (app/registry.ts): the drawer itself and its ⋯ menu item, there once a run
// is selected.

import type { DrawerRegistration, MenuItemRegistration } from "../app/registry.js";
import { lazyDrawer } from "../app/lazy-drawer.js";

export const eventsDrawer: DrawerRegistration = lazyDrawer({ id: "events", label: "Events", className: "events-drawer", closeTestId: "events-close", loading: "Loading Events…", load: async () => (await import("./EventsDrawer.js")).EventsDrawer });

export const eventsMenuItem: MenuItemRegistration = {
  id: "events", label: "Events", viewOnly: true, available: (run) => run !== undefined, select: (context) => context.openDrawer("events")
};
