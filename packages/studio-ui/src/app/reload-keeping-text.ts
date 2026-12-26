// Reload, and what was typed and not sent stands in its box again: one concern. Each box says what it holds as the page goes
// (input/carried-text.ts). It waits in this tab only, for the next load, and is taken out as that load begins.

const KEY = "omega-studio-unsent";

/** What was typed for an agent and one conversation of it, or a new one. */
export interface KeptText {
  readonly entry: { readonly id: string; readonly label: string };
  readonly thread?: string | undefined;
  /** The project it was typed in: another one never gets it. */
  readonly project: string;
  readonly text: string;
  readonly input: unknown;
  readonly raw?: string | undefined;
}

const boxes = new Set<() => readonly KeptText[]>();
let waiting: readonly KeptText[] = [];

/** `holds` is asked as the page goes. Returns what stops that. */
export function keepOverReload(holds: () => readonly KeptText[]): () => void {
  boxes.add(holds);
  return () => {
    boxes.delete(holds);
  };
}

export function reloadKeepingText(): void {
  const held = [...boxes].flatMap((holds) => holds());
  try {
    if (held.length > 0) sessionStorage.setItem(KEY, JSON.stringify(held));
  } catch {
    // A tab without storage loses them, as with the browser's own reload.
  }
  location.reload();
}

/** Called once as the page starts. */
export function restoreText(): void {
  try {
    const stored = sessionStorage.getItem(KEY);
    if (stored === null) return;
    sessionStorage.removeItem(KEY);
    const kept = JSON.parse(stored) as unknown;
    waiting = Array.isArray(kept) ? (kept as readonly KeptText[]) : [];
  } catch {
    // Nothing that can be read waited.
  }
}

/** What waited for the project that `of` names, once. */
export function takeWaiting(of: () => string | undefined): readonly KeptText[] {
  if (waiting.length === 0) return [];
  const project = of();
  const mine = waiting.filter((item) => item.project === project);
  waiting = waiting.filter((item) => item.project !== project);
  return mine;
}
