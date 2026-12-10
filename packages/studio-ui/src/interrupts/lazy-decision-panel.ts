// The DECISION panel as a separate chunk: it opens when a run waits or a decision is picked, so its code and the forms it
// holds stay out of the page's initial load (build/budgets.mjs).

import { lazyChunk } from "../app/lazy-chunk.js";

export const LazyDecisionPanel = lazyChunk(async () => (await import("./DecisionPanel.js")).DecisionPanel);
