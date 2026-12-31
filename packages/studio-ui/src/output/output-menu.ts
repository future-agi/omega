// Program output's registration (app/registry.ts): its drawer, loaded the first time it opens. The turn's ⋯ and the chat's ⋯
// offer it where the server says it keeps the output (capability `dev-output`: omega dev with its worker).

import { lazyDrawer } from "../app/lazy-drawer.js";
import type { DrawerRegistration } from "../app/registry.js";

export const OUTPUT_LABEL = "Program output";

export const outputDrawer: DrawerRegistration = lazyDrawer({
  id: "output",
  label: OUTPUT_LABEL,
  className: "output-drawer",
  closeTestId: "output-close",
  loading: "Loading Program output…",
  whenShown: true,
  load: async () => (await import("./OutputDrawer.js")).OutputDrawer,
});
