/**
 * The CURRENT terminal screen, live, for a running PTY.
 *
 * ## The defect this exists to remove
 *
 * The runners decided whether the composer was idle by regex over `recent(buf)` — the last ~1800
 * printable characters of the raw PTY byte stream. That is SCROLLBACK, not a screen. A TUI repaints,
 * so a byte tail routinely holds several frames at once, and `composerAvailable` is uniquely fragile
 * to that because it is negation-based: composer painted AND no "working…" anywhere in the window.
 * Once any frame in the window has said "working…", the predicate is false — and stays false no
 * matter what the terminal actually shows.
 *
 * Measured on a real Codex/gpt-5.6-terra run: the final window contained BOTH the live
 * `› type a task, or /help` composer AND a stale `working…` frame. `waitStableComposer` therefore
 * spun to its full budget and aborted the attempt as `composer-never-stable` while the terminal was
 * sitting idle at a ready prompt, waiting to be typed into. The prompt was never sent, and the
 * attempt was recorded as a harness failure rather than as the successful startup it was.
 *
 * The fix is not a better regex — no regex over a history window can answer "what is on screen now".
 * It is to render the bytes through the same headless xterm the capture pipeline already uses and ask
 * the emulator for its viewport.
 *
 * ## Why `text()` is synchronous
 *
 * xterm's `write` is asynchronous, and the predicates are called from tight polling loops in both
 * runners. Rather than colour those call sites async, the session keeps a cached viewport string and
 * refreshes it as writes drain. A predicate therefore reads the most recent FULLY PARSED screen,
 * which is exactly the guarantee it needs: never a torn frame, and never scrollback.
 */

import {
  createXtermScreenSession,
  snapshotXtermScreenSession,
  writeXtermScreenSession,
} from "./xterm-screen.mjs";

export const LIVE_SCREEN_PROTOCOL = "omega-pty-live-screen/v1";

/**
 * @param {{ columns?: number, rows?: number }} [options]
 * @returns {{ write(chunk: string): void, text(): string, drain(): Promise<string> }}
 */
export function createLiveScreen(options = {}) {
  const session = createXtermScreenSession({
    columns: options.columns ?? 100,
    rows: options.rows ?? 40,
  });
  let cached = "";
  let pending = Promise.resolve();

  function refresh() {
    const snapshot = snapshotXtermScreenSession(session, { includeRetained: false });
    cached = snapshot.viewport.map((row) => row.text).join("\n");
    return cached;
  }

  return {
    /** Feed raw PTY output. Writes are serialized; the cached viewport refreshes as they drain. */
    write(chunk) {
      if (chunk.length === 0) return;
      pending = pending
        .then(() => writeXtermScreenSession(session, chunk))
        .then(refresh, () => cached);
    },
    /** The most recent fully parsed viewport. Synchronous by design — see the module note. */
    text() {
      return cached;
    },
    /** Await every queued write, then return the settled viewport. */
    async drain() {
      await pending;
      return refresh();
    },
  };
}
