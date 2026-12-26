// The Runs sheet's registrations, and the Runs page (#/runs). Both load when first opened, from one chunk, which keeps the page's
// first load inside its size budget (build/budgets.mjs).
import type { ReactElement } from "react";
import { PageChunkShell } from "../app/chunk-frame.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import type { RunsFilter } from "../router/routes.js";
import type { Navigate } from "../router/useRoute.js";

export { RunsSheet as RunsDrawer, runsDrawer, runsMenuItem } from "./runs-menu.js";

/** The Runs page, filtered as its URL says. */
export const LazyRunsScreen = lazyChunk<{ readonly navigate: Navigate } & Partial<RunsFilter>>(
  (retry) => importChunk(retry, "runssheet", () => import("./RunsSheet.js")).then((found) => found.RunsScreen),
  { label: "Runs", whenShown: true, Shell: ({ failed, retry }): ReactElement => <PageChunkShell label="Runs" failed={failed} retry={retry} /> });
