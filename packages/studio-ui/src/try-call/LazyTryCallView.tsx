// The try-a-call view loads the first time one opens: it is large and only a click reaches it, so it stays out of the initial load
// (build/budgets.mjs). The view's own file and tests are unchanged.

import { lazy, Suspense, type ReactElement } from "react";
import type { TryCallViewProps } from "./TryCallView.js";

const View = lazy(() => import("./TryCallView.js").then((module) => ({ default: module.TryCallView })));

export function LazyTryCallView(props: TryCallViewProps): ReactElement {
  return <Suspense fallback={<section className="try-call" aria-busy="true"><p className="muted" role="status">Opening the call…</p></section>}><View {...props} /></Suspense>;
}
