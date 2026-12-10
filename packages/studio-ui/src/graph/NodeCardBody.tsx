// A node card's words on the map (STUDIO-10X §6.5): one concern, presentational. It draws what card-look.ts says and
// nothing else: the marks on the top edge, line 1 (status icon, name, kind), line 2 (what it is, or what it did), line
// 3 (status word, the pass a running loop step is in, own time, a person's wait, ×N for a step that ran more than
// once), a failed step's first error line, and on an Expanded map each run of a repeated step in order. A name or line 2
// that is cut, by the text or by CSS, carries its whole text as its title (cut-title.ts). A failed step's error shows at
// most two lines of its first line; when there is more, Show all opens the whole error on the card, every line of it and
// never cut (the card grows, and the map moves the rows below it down; its title stays), and Show less closes it again. Kept free of @xyflow/react so it renders on its own (tests render it to
// static markup).

import type { MouseEvent, ReactElement } from "react";
import { Icon } from "../icons/icons.js";
import type { CardLook } from "./card-look.js";
import { useCutTitle } from "./cut-title.js";

/** Whether a card's whole error is shown, and how to open or close it (absent where the card cannot, as in a test's markup). */
export interface ErrorControl {
  readonly open: boolean;
  readonly toggle: () => void;
}

export function NodeCardBody({ card, error }: { readonly card: CardLook; readonly error?: ErrorControl | undefined }): ReactElement {
  const { look } = card;
  const [nameRef, nameTitle] = useCutTitle<HTMLSpanElement>(card.name, card.name);
  const [line2Ref, line2Title] = useCutTitle<HTMLSpanElement>(card.line2?.full, card.line2?.short);
  return (
    <>
      {card.marks.length > 0 && (
        <span className="map-marks">
          {card.marks.map((mark) => <span key={mark.kind} className={`map-mark mark-${mark.kind}`} data-testid={`node-mark-${mark.kind}`}>{mark.text}</span>)}
        </span>
      )}
      <span className="map-line1">
        {/* One icon column on every card, empty where the status has no icon (the declared graph, Not run): the name has
            the same room before and after a run, so a run never wraps a name and never moves a row (slot-heights.ts). */}
        {look !== undefined && look.icon !== "none" ? <span className={`map-icon tone-${look.tone}`}><Icon name={look.icon} size={12} /></span>
          : card.glyph !== undefined ? <span className="map-icon tone-muted" aria-hidden="true">{card.glyph}</span>
            : <span className="map-icon" aria-hidden="true" data-testid="node-icon-room" />}
        <span className="node-name" data-testid="node-name" ref={nameRef} title={nameTitle}>{card.name}</span>
        <span className="node-kind" data-testid="node-kind">{card.kind}</span>
      </span>
      {card.line2 !== undefined && (
        <span className={card.line2.editLabel === undefined ? "map-line2" : "map-line2 map-line2-edit"} data-testid="node-line2" ref={line2Ref} title={line2Title}>
          <Line2 line={card.line2} />
        </span>
      )}
      {look !== undefined && (
        <span className="map-line3" data-testid="node-status-line">
          <span className={`status-word tone-${look.tone}`} data-testid="node-status-word">{look.word}</span>
          {card.pass !== undefined && <span className="node-pass" data-testid="node-pass">{card.pass}</span>}
          {card.time !== undefined && <span className="node-time" data-testid="node-time">{card.time}</span>}
          {card.wait !== undefined && <span className="node-wait" data-testid="node-wait">{card.wait}</span>}
          {card.repeat !== undefined && (
            <span className="node-repeat" data-testid="node-repeat" title={card.repeat.words} aria-label={card.repeat.words}>{card.repeat.text}</span>
          )}
        </span>
      )}
      {card.runs !== undefined && (
        <ol className="map-runs" data-testid="node-runs" aria-label={`Each run of ${card.name}`}>
          {card.runs.map((run) => (
            <li key={run.at} className={run.failed ? "map-run failed" : "map-run"} data-testid="node-run" data-run={run.at} title={run.line?.full}>
              <span className="map-run-label">{run.label}</span>
              <span className="map-run-line">{run.line?.short ?? ""}</span>
              {run.time !== undefined && <span className="map-run-time">{run.time}</span>}
            </li>
          ))}
          {card.moreRuns > 0 && <li className="map-run more" data-testid="node-runs-more">{`and ${card.moreRuns} more in the chat`}</li>}
        </ol>
      )}
      {card.error !== undefined && <CardError text={card.error} control={error} />}
    </>
  );
}

/** Line 2's words: a fork's edited field keeps its label plain and its new value highlighted (map.css .map-edit-value). */
function Line2({ line }: { readonly line: NonNullable<CardLook["line2"]> }): ReactElement {
  const label = line.editLabel;
  if (label === undefined) return <>{line.short}</>;
  const value = line.short.startsWith(label) ? line.short.slice(label.length) : line.short;
  return <>{value === line.short ? "" : label}<span className="map-edit-value">{value}</span></>;
}

/** A failed step's error under its card: two lines at most, or the whole of it once opened (see the file's head). */
function CardError({ text, control }: { readonly text: NonNullable<CardLook["error"]>; readonly control: ErrorControl | undefined }): ReactElement {
  const open = control?.open === true;
  const [ref, cutTitle] = useCutTitle<HTMLSpanElement>(text.full, text.short);
  // Opened, it keeps its whole text as its title (it had one at rest, or it could not have been opened).
  const title = open ? text.full : cutTitle;
  const toggle = (event: MouseEvent) => { event.stopPropagation(); control?.toggle(); };
  return (
    <span className="map-error-block">
      <span className={open ? "map-error open" : "map-error"} data-testid="node-error-line" ref={ref} title={title}>
        {open ? text.full : text.short}
      </span>
      {control !== undefined && (open || title !== undefined) && (
        <button type="button" className="map-error-more" data-testid="node-error-more" aria-expanded={open} onClick={toggle}
          aria-label={open ? "Show less of the error" : "Show the whole error"}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </span>
  );
}
