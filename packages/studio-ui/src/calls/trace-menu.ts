// Timing's registrations (app/registry.ts): its drawer and its ⋯ menu item, there once a run is selected.

import type { DrawerRegistration, MenuItemRegistration } from "../app/registry.js";
import { lazyDrawer } from "../app/lazy-drawer.js";

export const traceDrawer: DrawerRegistration = lazyDrawer({ id: "trace", label: "Timing", className: "trace-drawer", closeTestId: "trace-close", loading: "Loading Timing…", load: async () => (await import("./TraceDrawer.js")).TraceDrawer });

export const traceMenuItem: MenuItemRegistration = {
  id: "trace", label: "Timing", viewOnly: true, available: (run) => run !== undefined, select: (context) => context.openDrawer("trace")
};
