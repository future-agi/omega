// The Runs sheet's registrations, and the Runs page (#/runs). Both load when first opened, from one chunk, which keeps the page's
// first load inside its size budget (build/budgets.mjs).
import { Suspense, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import type { Navigate } from "../router/useRoute.js";

export { RunsSheet as RunsDrawer, runsDrawer, runsMenuItem } from "./runs-menu.js";

const RunsScreenChunk = lazyPart("Runs", () => import("./RunsSheet.js").then((found) => found.RunsScreen));

const waiting = <main className="home-page" aria-busy="true"><div className="home-column"><p className="muted" role="status">Loading…</p></div></main>;

/** The Runs page, filtered as its URL says. */
export function LazyRunsScreen(props: { readonly navigate: Navigate; readonly project?: string; readonly status?: string }): ReactElement {
  return <Suspense fallback={waiting}><RunsScreenChunk {...props} /></Suspense>;
}
