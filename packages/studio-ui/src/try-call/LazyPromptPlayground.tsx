// Lazy-loaded Prompt Playground wrapper: keeps the Playground & Version Diff chunk out of the initial Studio bundle.

import { lazy, Suspense, type ReactElement } from "react";
import type { PromptPlaygroundProps } from "./PromptPlayground.js";

const Playground = lazy(() => import("./PromptPlayground.js"));

export function LazyPromptPlayground(props: PromptPlaygroundProps): ReactElement {
  return (
    <Suspense fallback={<section className="playground" aria-busy="true"><p className="muted" role="status">Opening Prompt Playground…</p></section>}>
      <Playground {...props} />
    </Suspense>
  );
}
