// The fork panel as a separate chunk: it opens when a step is picked to fork from, so its code and the state editor it
// holds stay out of the page's initial load (build/budgets.mjs).

import { lazyChunk } from "../app/lazy-chunk.js";

export const LazyForkPanel = lazyChunk(async () => (await import("./ForkPanel.js")).ForkPanel);
