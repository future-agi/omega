// The Switch to a real model sheet (SwitchModelSheet.tsx) for an echo answer's line and the model choice: its own chunk, loaded when it
// is first opened, with the sheet's frame in its place while it loads and when it did not load.
import { HeaderSheetShell } from "../app/chunk-frame.js";
import { importChunk, lazyChunk } from "../app/lazy-chunk.js";
import type { SwitchModelSheetProps } from "./SwitchModelSheet.js";

export const LazySwitchModelSheet = lazyChunk<SwitchModelSheetProps>(
  (retry) =>
    importChunk(retry, "switchmodelsheet", () => import("./SwitchModelSheet.js")).then(
      (found) => found.SwitchModelSheet,
    ),
  {
    label: "Switch model",
    whenShown: true,
    Shell: ({ close, failed, retry }) => (
      <HeaderSheetShell
        close={close}
        failed={failed}
        retry={retry}
        titleId="switch-model-title"
        title="Switch off offline echo model"
        label="Switch model sheet"
        loading="Loading the models…"
      />
    ),
  },
);
