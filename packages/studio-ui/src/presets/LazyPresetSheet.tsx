// The Assistants sheet, loaded the first time it opens so its editor, detail and search code stay out of the page's first load.

import { lazy, Suspense, type ComponentProps, type ReactElement } from "react";

const Loaded = lazy(async () => ({ default: (await import("./PresetSheet.js")).PresetSheet }));

export function LazyPresetSheet(props: ComponentProps<typeof Loaded>): ReactElement {
  return <Suspense fallback={null}><Loaded {...props} /></Suspense>;
}
