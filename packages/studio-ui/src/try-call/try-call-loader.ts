// "Try this call" (TryCallView.tsx, with its request builder and its style) is a separate chunk, outside the page's
// initial load size (build/budgets.mjs): the step view shows it only after a person asks to try a call. The import starts
// when this module loads, so it is usually there before anyone asks; while it loads, the step's place shows "Loading the
// call…", and a chunk that does not load says so in the same place.

import { Suspense, createElement, lazy, type ComponentType, type ReactElement } from "react";
import type { TryCallViewProps } from "./TryCallView.js";

let loaded: ComponentType<TryCallViewProps> | undefined;
const failed = (): ReactElement => createElement("p", { className: "problem", role: "alert", "data-testid": "try-call-unloaded" },
  "Try this call could not load. Reload the page to try again.");
const chunk: Promise<{ default: ComponentType<TryCallViewProps> }> = import("./TryCallView.js").then((module) => {
  loaded = module.TryCallView;
  return { default: loaded };
}, () => ({ default: failed }));
const LazyTryCallView = lazy(() => chunk);
const fallback = createElement("p", { className: "muted", "aria-busy": true }, "Loading the call…");

export function TryCallView(props: TryCallViewProps): ReactElement {
  return loaded !== undefined ? createElement(loaded, props) : createElement(Suspense, { fallback }, createElement(LazyTryCallView, props));
}
