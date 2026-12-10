// A turn's branch switcher: "‹ Branch 2 of 3 ›  Fork: content changed at Research". One group named for the turn, with a labelled Previous
// branch and Next branch button (44 x 44 tap targets, drawn as arrow icons) around the plain-words position, and the
// branch's one name beside it (turn-model.ts versionName). ← → (and Home, End) move while focus is inside it; alt+← / alt+→
// do the same from anywhere in the turn, or for the turn the map shows (version-keys.ts). Both buttons stay; the one at an
// end with no branch that way is disabled and drawn faded. The story draws a turn again for the branch it moves to, so a
// move made from the keyboard gives focus back to the new switcher. On a fork, a labelled "Back to original" button beside the
// name opens the turn as asked in one click, however many branches away it is. A move says "Opening Branch 2…" until the story
// draws the branch (or for 8 s, when it does not open). The switcher starts its own line at the left (versions-switcher.css), so
// the arrows keep their place from branch to branch.

import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { useStepName } from "../fork/StepNames.js";
import { Icon } from "../icons/icons.js";
import { originalRunOf } from "./original-run.js";
import { branchWord, versionName, type Turn, type TurnVersion } from "./turn-model.js";
import "./versions-switcher.css";

export interface VersionsSwitcherProps {
  readonly turn: Turn;
  readonly version: TurnVersion;
  readonly onPick: (runId: string) => void;
}

/** Where a key moves the switcher from version index `at` of `count`: undefined for a key it does not take. */
export function switcherMove(key: string, at: number, count: number): number | undefined {
  const to: Readonly<Record<string, number>> = { ArrowLeft: at - 1, ArrowDown: at - 1, ArrowRight: at + 1, ArrowUp: at + 1, Home: 0, End: count - 1 };
  return to[key] === undefined ? undefined : Math.max(0, Math.min(count - 1, to[key]!));
}

/** The turn whose switcher takes focus when it is drawn again (a move from the keyboard re-draws the turn), and until when. */
let refocus: { readonly turn: number; readonly until: number } | undefined;

/** Gives focus to turn `number`'s switcher once the story draws it for the version a key moved to (within 3 s). */
export function keepSwitcherFocus(number: number): void {
  refocus = { turn: number, until: Date.now() + 3_000 };
}

export function VersionsSwitcher({ turn, version, onPick }: VersionsSwitcherProps): ReactElement {
  const at = turn.versions.indexOf(version);
  const count = turn.versions.length;
  const box = useRef<HTMLSpanElement>(null);
  /** The branch a move asked for, while the story has not drawn it yet. */
  const [opening, setOpening] = useState<{ readonly from: string; readonly number: number }>();
  const shownOpening = opening !== undefined && opening.from === version.runId ? opening : undefined;
  useEffect(() => {
    if (shownOpening === undefined) return undefined;
    const timer = setTimeout(() => { setOpening(undefined); }, 8_000);
    return () => { clearTimeout(timer); };
  }, [shownOpening]);
  useEffect(() => {
    if (refocus === undefined || refocus.turn !== turn.number) return;
    const due = refocus.until >= Date.now();
    refocus = undefined;
    if (due) box.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [turn.number, version.runId]);
  const go = (index: number, keyboard = false) => {
    const target = turn.versions[index];
    if (target === undefined || index === at) return;
    if (keyboard) keepSwitcherFocus(turn.number);
    setOpening({ from: version.runId, number: target.number });
    onPick(target.runId);
  };
  // The turn as asked; a fork's way back to it (the map's head offers the same on a phone: original-run.ts).
  const stepName = useStepName();
  const originalRun = originalRunOf(turn, version);
  const original = originalRun === undefined ? -1 : turn.versions.findIndex((item) => item.runId === originalRun);
  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    // alt+← / alt+→ are the page's keys (the same move); another modifier is someone else's.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const to = switcherMove(event.key, at, count);
    if (to === undefined) return;
    event.preventDefault();
    go(to, true);
  };
  return (
    <span className="turn-versions" data-testid="turn-versions">
      <span ref={box} role="group" className="version-switch" data-testid="version-switch" aria-label={`Branches of turn ${turn.number}`}
        aria-busy={shownOpening === undefined ? undefined : true}
        aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight" onKeyDown={onKeyDown}>
        <button type="button" className="version-step" data-testid="version-previous" aria-label="Previous branch" disabled={at <= 0}
          title="Previous branch (← or alt+←)" onClick={() => go(at - 1)}><Icon name="back" size={20} /></button>
        <span className="version-label" data-testid="version-label" aria-live="polite" aria-atomic="true">{branchWord(version.number, count)}</span>
        <button type="button" className="version-step" data-testid="version-next" aria-label="Next branch" disabled={at >= count - 1}
          title="Next branch (→ or alt+→)" onClick={() => go(at + 1)}><Icon name="chevron" size={20} /></button>
      </span>
      <span className="version-name" data-testid="version-name">{versionName({ ...version, stepName })}</span>
      {original >= 0 && original !== at && <button type="button" className="version-back" data-testid="version-back"
        onClick={() => go(original, true)}>Back to original</button>}
      {shownOpening !== undefined && <span className="version-opening" data-testid="version-opening" role="status">{`Opening Branch ${shownOpening.number}…`}</span>}
    </span>
  );
}
