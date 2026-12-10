// The dataset view's inline shell for a chosen test run's chunk (experiments/ExperimentShown.tsx): its line, why the last
// attempt failed and which it was (app/chunk-frame.tsx ChunkRetry), and Try again once the automatic attempts are over.

import { useEffect, useRef, type ReactElement } from "react";
import { chunkLine, ChunkRetry } from "../app/chunk-frame.js";
import type { ChunkShellState } from "../app/lazy-chunk.js";

export function TestRunShell({ failed, retry }: ChunkShellState): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  // Try again takes focus from the page or from inside this box, not from a control elsewhere.
  useEffect(() => {
    const active = document.activeElement;
    if (retry === undefined || (active !== null && active !== document.body && !box.current?.contains(active))) return;
    box.current?.querySelector<HTMLElement>('[data-testid="chunk-retry"]')?.focus();
  }, [retry]);
  return <div ref={box}><p className="muted" role="status">{chunkLine("This test run", "Loading…", failed, retry)}</p><ChunkRetry retry={retry} /></div>;
}
