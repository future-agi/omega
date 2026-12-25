// The map pane's head (STUDIO-10X §6.5 "Header", §6.14): one concern, presentational. Below 1024 px its way back to the
// story ("← Chat"); where the map is, in the story's words (or that a plan is previewed);
// Jump to latest beside an older turn; Back to original on a fork while the story is out of sight; [Map | Timing | History]
// (a run with no chat says why it has no History); Aggregated | Expanded with the map; the Timing sheet's
// Close; at its side, how far the tests this page started are; and under it, when the entry takes a message, a one-line
// box and Send, so the map runs on its own (the story's send does the rest).

import { useState, type ReactElement, type ReactNode, type RefObject } from "react";
import { MapTimingToggle } from "../calls/MapTimingToggle.js";
import type { MapMode } from "../graph/flow.js";
import { MapModeToggle } from "../graph/MapModeToggle.js";
import { ComposerBox } from "../input/ComposerBox.js";
import "../story/versions-switcher.css";

export interface MapHeadProps {
  /** Below 1024 px: "← Chat", which takes focus when the map opens there. */
  readonly back: { readonly ref: RefObject<HTMLButtonElement>; readonly onClick: () => void } | undefined;
  /** Where the map is ("Turn 1 of 2 (older)"), or the preview's words. */
  readonly where: string;
  /** With no run shown, a link to the agent's last run beside its words ("Last run 2 min ago · Open"). */
  readonly open?: string | undefined;
  readonly preview: boolean;
  /** Jump to latest, while an older turn is shown: selects the latest turn. */
  readonly latest?: (() => void) | undefined;
  /** Below 1280 px the header holds Story | Map | History, so the head keeps Timing alone (one switch on screen). */
  readonly headerViews?: boolean;
  /** [Map | Timing], once a turn is shown and the server serves its trace. */
  readonly timing: { readonly shown: boolean; readonly toggle: () => void } | undefined;
  /** History in the same control, when the run has a thread to read; `shown` while its drawer is open. */
  readonly history?: { readonly shown: boolean; readonly toggle: () => void } | undefined;
  /** Aggregated | Expanded, only while a step of the turn shown ran more than once and the map (not Timing) shows. */
  readonly mode: { readonly mode: MapMode; readonly setMode: (mode: MapMode) => void } | undefined;
  /** The Timing sheet's own Close (1024 to 1279 px). */
  readonly closeSheet: (() => void) | undefined;
  readonly side: ReactNode;
  /** A run with no chat to read: one line says why there is no History beside Map | Timing. */
  readonly noHistory?: boolean;
  /** While the story is out of sight and the turn shown is a fork: "Back to original", as the turn's branch switcher has it. */
  readonly original?: (() => void) | undefined;
  /** A message box and Send, while the entry takes a message and can be sent one now (StoryColumn's send). */
  readonly run?: { readonly agent: string; readonly send: (message: string) => void; readonly busy?: boolean } | undefined;
}

export function MapHead({ back, where, open, preview, latest, headerViews, timing, history, noHistory, original, mode, closeSheet, side, run }: MapHeadProps): ReactElement {
  return (
    <>
    <div className="map-head">
      {back !== undefined && (
        <button type="button" className="text-button" ref={back.ref} onClick={back.onClick} data-testid="map-back">← Chat</button>
      )}
      <span className="map-where" data-testid="map-where" data-preview={preview}>{where}</span>
      {open !== undefined && <><span className="muted" aria-hidden="true">·</span><a className="link-button map-open" href={open} data-testid="map-last-run">Open</a></>}
      {latest !== undefined && <button type="button" className="link-button map-latest" onClick={latest} data-testid="map-latest">Jump to latest</button>}
      {/* A phone shows the story, the map or History one at a time: the fork's way back sits in the branch's head on each. */}
      {original !== undefined && <button type="button" className="version-back" onClick={original} data-testid="map-version-back">Back to original</button>}
      {/* [Map | Timing | History] (§6.5, §6.14): one control, there once a turn has a trace or a thread; out of sight
          (still mounted, so Shift+T works) while the run record or the conversations list is open (calls.css). Below
          1280 px the header's group has Map and History, so Timing is its only choice here. */}
      {(timing !== undefined || (history !== undefined && headerViews !== true)) && (
        <MapTimingToggle timing={timing} history={headerViews === true ? undefined : history} alone={headerViews === true} />
      )}
      {/* History lists a chat's checkpoints: a run with no chat says so in one line, never a choice it cannot open. */}
      {noHistory === true && history === undefined && <span className="map-no-history quiet" data-testid="map-no-history">No History: this run has no chat.</span>}
      {/* Aggregated | Expanded changes only the map, so it is not offered while Timing is in the map's place (the
          choice is kept for when the map comes back). */}
      {mode !== undefined && <MapModeToggle mode={mode.mode} setMode={mode.setMode} />}
      {/* Timing's sheet has its own Close (1024 to 1279 px; the toggle is out of sight there, mounted for Shift+T);
          the run record's drawer, which lies on the sheet, has its own. */}
      {closeSheet !== undefined && <button type="button" className="text-button sheet-close" onClick={closeSheet} data-testid="sheet-close">Close</button>}
      {/* Only while the tests this page started run or after they finished: how far they are (no link otherwise). */}
      <span className="map-side">{side}</span>
    </div>
    {run !== undefined && <MapRun {...run} />}
    </>
  );
}

/** The map's own way to run, in the same box as the story's composer: what is typed goes as the story's next message. */
function MapRun({ agent, send, busy = false }: NonNullable<MapHeadProps["run"]>): ReactElement {
  const [text, setText] = useState("");
  const message = text.trim();
  const go = () => { if (message === "" || busy) return; send(message); setText(""); };
  return (
    <form className="map-run" data-testid="map-run" onSubmit={(event) => { event.preventDefault(); go(); }}>
      <ComposerBox
        field={<textarea className="composer-message" rows={2} value={text} onChange={(event) => setText(event.target.value)} placeholder={`Message ${agent}`}
          aria-label={`Message ${agent}`} data-testid="map-run-input"
          onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); go(); } }} />}
        actions={<button type="submit" className="button" data-variant="primary" disabled={message === "" || busy} data-testid="map-run-send" data-part="send">Send</button>} />
    </form>
  );
}
