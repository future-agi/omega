import { useLiveState } from "./live-state.js";
import type { CollapsedPaste } from "./paste-collapse.js";

interface ComposerDraft {
  readonly text: string;
  readonly held?: string | undefined;
  readonly boundary?: string | undefined;
  readonly pastes: readonly CollapsedPaste[];
}

function joined(held: string | undefined, text: string): string {
  if (!held) return text;
  if (!text) return held;
  return `${held}${/\s$/.test(held) || /^\s/.test(text) ? "" : "\n"}${text}`;
}

/** One synchronous owner for visible input, suspended prose and its paste payloads.
 * Rendering reads only text; consumers read the whole draft. Taking a command restores
 * held text BEFORE command effects run, so synchronous and async producers both append
 * to the same draft. There is no post-submit write that can overwrite those effects.
 */
export function useComposerDraft() {
  const [painted, write, read] = useLiveState<ComposerDraft>({ text: "", pastes: [] });
  const text = (): string => { const value = read(); return joined(value.held, value.text); };
  const edit = (next: string): void => {
    const value = read();
    const boundary = value.held ?? value.boundary;
    if (boundary && next.startsWith(boundary + "/")) {
      write({ text: next.slice(boundary.length), held: boundary, pastes: value.pastes });
    } else {
      write({ ...value, text: next, boundary: value.held === undefined && next === boundary ? boundary : undefined });
    }
  };
  const replace = (next: string | ((previous: string) => string)): void => {
    const value = read();
    // Updaters already consume the whole draft. Direct replacements (history, palette,
    // async controller staging) replace the editable part, never the suspended part.
    const merged = typeof next === "function" ? next(text()) : value.held && next.startsWith(value.held) ? next : joined(value.held, next);
    write({ text: merged, pastes: value.pastes });
  };
  return {
    value: painted.text,
    read: text,
    editable: (): string => read().text,
    edit,
    replace,
    clear: (): void => write({ text: "", pastes: [] }),
    capture: (chunk: string): void => {
      const next = text() + chunk;
      write({ text: next, boundary: next, pastes: read().pastes });
    },
    stageCommand: (line: string): void => {
      const draft = text();
      const held = draft.endsWith(line) ? draft.slice(0, -line.length) : draft;
      write({ text: line, held, pastes: read().pastes });
    },
    take: (next: string): string => {
      edit(next);
      const value = read();
      write({ text: value.held ?? "", boundary: value.held, pastes: value.pastes });
      return value.text;
    },
    pastes: (): readonly CollapsedPaste[] => read().pastes,
    setPastes: (pastes: readonly CollapsedPaste[]): void => write({ ...read(), pastes }),
    retainCurrentPastes: (): void => write({ ...read(), pastes: read().pastes.filter(paste => text().includes(paste.placeholder)) }),
  };
}
