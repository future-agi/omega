// Lazy-loaded Prompt Playground wrapper: keeps the Playground & Version Diff chunk out of the initial Studio bundle.

import { Suspense, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import type { PromptPlaygroundProps } from "./PromptPlayground.js";

const Playground = lazyPart("Prompt Playground", async () => (await import("./PromptPlayground.js")).default);

export function LazyPromptPlayground(props: PromptPlaygroundProps): ReactElement {
  return (
    <Suspense fallback={<section className="playground" aria-busy="true"><p className="muted" role="status">Opening Prompt Playground…</p></section>}>
      <Playground {...props} />
    </Suspense>
  );
}
