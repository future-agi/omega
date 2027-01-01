/**
 * Where a part of the look stands. Every part is as wide as the page between its two edges ({@link surfaceWidth}: never wider than
 * PAGE_COLUMNS), and knows by itself how to get there: inside the chat and inside a surface it reaches out of the column of the words to
 * the edges, elsewhere it takes the `columns` of the window that it is given.
 */
import { createContext, useContext, type ReactNode } from "react";
import { insideMargins, surfaceEdge, surfacePad, surfaceWidth } from "../../page.js";
import type { Roles } from "../../theme.js";

/** A surface by its name in {@link Roles}. */
export type Fill =
  | "surface"
  | "raised"
  | "youBand"
  | "youLanding"
  | "box"
  | "plate"
  /** The same as `surface`: a card about something that failed has a red title and no colour of its own. */
  | "failed"
  | "added"
  | "removed";

export interface Place {
  /** Of the window. */
  readonly columns: number;
  /** From the place of the part to the edge where surfaces begin; negative inside a column of words. */
  readonly left: number;
  /** Of a surface, from edge to edge. */
  readonly width: number;
  /** From that edge to the words. */
  readonly pad: number;
  /** Cells for words. In a narrow frame they reach up to its right side, so that they have the same room as on a surface. */
  readonly room: number;
  /** What the part stands on; undefined on the page. */
  readonly on: Fill | undefined;
  /** Inside the thin frame that stands for a surface: its edges are then the inner sides of that frame, and nothing is written over it. */
  readonly isFramed: boolean;
}

const Around = createContext<Place | undefined>(undefined);

/** For whoever sets a column of words in by {@link import("../../page.js").marginOf}: the parts in it find their edges again. */
export function InWords({
  columns,
  on,
  isFramed = false,
  children,
}: {
  readonly columns: number;
  readonly on?: Fill | undefined;
  readonly isFramed?: boolean;
  readonly children?: ReactNode;
}) {
  return <Around.Provider value={placeInWords(columns, on, isFramed)}>{children}</Around.Provider>;
}

const places = new Map<string, Place>();
/** One object for each, so that a drawing of the parent alone does not draw what is inside again. */
function placeInWords(columns: number, on: Fill | undefined, isFramed: boolean): Place {
  const name = `${columns} ${on ?? ""} ${isFramed}`;
  let place = places.get(name);
  if (place === undefined) {
    if (places.size > 200) places.clear();
    const hasPad = surfacePad(columns) > 0;
    // Inside a frame: its side, the sign of the marked row, a blank, the words.
    const pad = !isFramed ? surfacePad(columns) : hasPad ? 2 : 0;
    const width = Math.max(1, surfaceWidth(columns) - (isFramed ? 2 : 0));
    place = {
      columns,
      left: -pad,
      width,
      pad,
      room: hasPad ? insideMargins(columns) : width,
      on,
      isFramed,
    };
    places.set(name, place);
  }
  return place;
}

/** `columns` counts only where nothing around says it. */
export function usePlace(columns: number | undefined): Place {
  const around = useContext(Around);
  if (around !== undefined) return around;
  const window = columns ?? 80;
  return {
    columns: window,
    left: surfaceEdge(window),
    width: surfaceWidth(window),
    pad: surfacePad(window),
    room: insideMargins(window),
    on: undefined,
    isFramed: false,
  };
}

/** The fill that is really drawn: undefined where this terminal shows none. */
export const fillOf = (roles: Roles, fill: Fill | undefined): string | undefined =>
  fill === undefined ? undefined : roles[fill];
