// Reload, and what was typed and not sent stands in its box again: one concern. Each box says what it holds as the page goes
// (input/carried-text.ts). It waits in this tab only, for the next load, and is taken out as that load begins.

const KEY = "omega-studio-unsent";

/** What was typed for an agent and one conversation of it, or a new one. */
export interface KeptText {
  readonly entry: { readonly id: string; readonly label: string };
  readonly thread?: string | undefined;
  /** The project it was typed in and the person who was signed in: nobody else gets it, nor another project. */
  readonly owner: string;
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

/** Loads the page anew. What the tab cannot store is named first, and then it is the person's choice. */
export function reloadKeepingText(): void {
  const size = (item: KeptText) => item.text.length + (item.raw?.length ?? 0);
  const held = [...boxes].flatMap((holds) => holds()).sort((a, b) => size(a) - size(b));
  let fits = 0;
  // The shortest first: a very long text does not take the others with it.
  try {
    for (; fits < held.length; fits += 1)
      sessionStorage.setItem(KEY, JSON.stringify(held.slice(0, fits + 1)));
  } catch {
    const names = [...new Set(held.slice(fits).map((item) => item.entry.label))].join(" and ");
    const asked = `What you typed for ${names} is too long to be kept over the reload. Copy it first, or reload without it now?`;
    if (!confirm(asked)) return;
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

/** What waited for the owner that `of` names, once. */
export function takeWaiting(of: () => string | undefined): readonly KeptText[] {
  if (waiting.length === 0) return [];
  const owner = of();
  const mine = waiting.filter((item) => item.owner === owner);
  waiting = waiting.filter((item) => item.owner !== owner);
  return mine;
}

/** Nothing waits any longer. */
export function letWaitingGo(): void {
  waiting = [];
}
