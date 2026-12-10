// The one Compare checkpoints drawer, registered by name and loaded when it is first opened.

import { lazyDrawer } from "../app/lazy-drawer.js";

export const COMPARE_DRAWER_ID = "compare-checkpoints";

export const compareDrawer = lazyDrawer({
  id: COMPARE_DRAWER_ID, label: "Compare saved points", className: "checkpoint-diff", closeTestId: "checkpoint-compare-close",
  loading: "Loading the comparison…", load: async () => (await import("./CompareDrawer.js")).CompareDrawer
});
