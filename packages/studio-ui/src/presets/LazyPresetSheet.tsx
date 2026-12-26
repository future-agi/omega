// The Assistants sheet, loaded the first time it opens so its editor, detail and search code stay out of the page's first load.

import { Suspense, type ComponentProps, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";

const Loaded = lazyPart("Saved settings", async () => (await import("./PresetSheet.js")).PresetSheet, true);

export function LazyPresetSheet(props: ComponentProps<typeof Loaded>): ReactElement {
  return <Suspense fallback={null}><Loaded {...props} /></Suspense>;
}
