// How tall each card's slot is on the map (STUDIO-10X §6.5, lane S2-GRAPH): one concern, a pure rule and the hook that
// keeps it. The layout reserves room from what is drawn, never a fixed slot: a card's slot is the height the map measured
// for it, rounded up to SLOT_GRID, and never less than NODE_HEIGHT (the 76 px of a card that ran). Three rules keep the
// map still where it should be:
//   - On the declared graph a card has no status line yet; its slot keeps RUN_LINE for it, so a run that only adds that
//     line moves no card. Line 1 keeps the status icon's column on every card (NodeCardBody), so a name has the same room
//     before and after a run and wraps the same way.
//   - While one run is shown (and the person opens or closes nothing), a slot never shrinks: scrubbing back to an earlier
//     step hides a failed step's error, and the rows below it stay where they were. A new run, Aggregated or Expanded,
//     or an error opened or closed starts again from what is measured then.
//   - Expanded keeps the room each repeated step's list of runs takes over the whole turn (`reserve`).
// So a failed step whose error runs long makes its row taller and moves the rows below it down, instead of covering them.

import { useMemo, useRef } from "react";
import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { NODE_HEIGHT } from "./layout.js";

/** What a run adds to a card that had not run: its status line (18 px) and the 2 px above it. */
export const RUN_LINE = 20;
/** Slots grow in steps of 4 px, so a sub-pixel difference between engines never moves a row. */
export const SLOT_GRID = 4;
/** A card may be up to 2 px taller than its slot (a 1.5 px failed or edited border) without taking a larger one. */
const SLACK = 2;

/** A card's slot from its measured height: with RUN_LINE kept when no run is shown on it, and an Expanded list's room. */
export function slotHeight(measured: number | undefined, ranShown: boolean, reserve = 0): number {
  const content = measured === undefined ? 0 : measured + (ranShown ? 0 : RUN_LINE) - SLACK;
  return Math.max(NODE_HEIGHT, reserve, Math.ceil(content / SLOT_GRID) * SLOT_GRID);
}

export interface SlotInput {
  readonly graph: Pick<StudioGraphDocument, "nodes" | "fingerprint" | "xray">;
  /** Each node's measured height (flow units), as @xyflow/react reported it. */
  readonly measured: ReadonlyMap<string, { readonly height: number }>;
  /** A run is shown (its top-level cards have their status lines). */
  readonly ran: boolean;
  /** The run shown, if any; with `mode` and `open`, what keeps slots from shrinking while it stays the same. */
  readonly runId: string | undefined;
  readonly mode: string;
  readonly open: ReadonlySet<string>;
  /** Expanded lists' room, by node. */
  readonly reserve: ReadonlyMap<string, number>;
}

export interface Held {
  readonly key: string;
  /** The height each card is held at: its first new measurement after the key changed, then the largest since. */
  readonly heights: ReadonlyMap<string, number>;
  /** The measurements last read, and the cards measured anew since the key changed. */
  readonly seen: ReadonlyMap<string, number>;
  readonly touched: ReadonlySet<string>;
}

/**
 * The heights held after reading `now` (each card's measured height) under `key`: a new key starts again from `now`;
 * under the same key a card measured anew for the first time takes that height (what was measured before belonged to
 * the drawing before), and after that only grows.
 */
export function holdHeights(held: Held | undefined, key: string, now: ReadonlyMap<string, number>): Held {
  if (held === undefined || held.key !== key) return { key, heights: new Map(now), seen: now, touched: new Set() };
  const heights = new Map(held.heights);
  const touched = new Set(held.touched);
  for (const [id, height] of now) {
    if (held.seen.get(id) === height) continue;
    heights.set(id, touched.has(id) ? Math.max(heights.get(id) ?? 0, height) : height);
    touched.add(id);
  }
  return { key, heights, seen: now, touched };
}

/** The slots the layout gets, by node id (see the file's head). */
export function useSlotHeights(input: SlotInput): ReadonlyMap<string, number> {
  const { graph, measured, ran, runId, mode, open, reserve } = input;
  const key = `${graph.fingerprint}:${graph.xray.requested}|${runId ?? ""}|${mode}|${[...open].sort().join(",")}`;
  const measuredKey = [...measured].map(([id, size]) => `${id}:${size.height}`).join(",");
  const reserveKey = [...reserve].map(([id, height]) => `${id}:${height}`).join(",");
  const held = useRef<Held | undefined>(undefined);
  return useMemo(() => {
    const state = holdHeights(held.current, key, new Map([...measured].map(([id, size]) => [id, size.height])));
    held.current = state;
    const out = new Map<string, number>();
    for (const node of graph.nodes) {
      if (node.subgraph?.expanded === true) continue;
      out.set(node.id, slotHeight(state.heights.get(node.id), ran && node.parentId === null, reserve.get(node.id)));
    }
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, measuredKey, reserveKey, ran, graph]);
}

/** A stable text for a set of slots, to key the layout's memo on. */
export const slotsKey = (slots: ReadonlyMap<string, number>): string => [...slots].map(([id, height]) => `${id}:${height}`).join(",");
