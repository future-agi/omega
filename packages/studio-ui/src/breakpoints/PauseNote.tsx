// What a paused run waits at, in the run bar (UX spec §4.12): "Paused before final", next to its one action,
// Continue. Nothing for a run that is not paused at a breakpoint.

import type { ReactElement } from "react";
import type { RunModel } from "../run/run-model.js";
import { pauseWords } from "./breakpoint-rules.js";

export function PauseNote({ run }: { readonly run: RunModel | undefined }): ReactElement | null {
  const words = run?.status === "paused" ? pauseWords(run.view?.pause) : undefined;
  return words === undefined ? null : <span className="pause-note" data-testid="pause-note">{words}</span>;
}
