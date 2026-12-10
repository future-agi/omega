// The run record and Timing below 1280 px (STUDIO-10X §6.3 widths, §6.14): one concern. They open where the window
// has room for them and never over the story's composer. From 1024 px they open as a 480 px sheet at the story's right
// (the map pane in sheet form, with its own Close; the story stays in view beside it). Narrower they open full-screen
// in the map's place, with "← Conversation", which closes them again; one opened from the story goes back to the story
// when it is closed (its own Close, Esc, or the way back). At 1280 px and wider nothing changes: they are the map's.

import { useCallback, useEffect, useRef } from "react";

export interface NarrowDrawersInput {
  /** Two columns (1280 px and wider). */
  readonly wide: boolean;
  /** 1024 to 1279 px: Story / Map in the header. */
  readonly segmented: boolean;
  /** The map pane is the column shown (a narrow window shows one). */
  readonly mapOpen: boolean;
  readonly setMapOpen: (open: boolean) => void;
  /** A drawer (the run record) or Timing is open. */
  readonly open: boolean;
  readonly close: () => void;
}

export interface NarrowDrawers {
  /** The map pane is a 480 px sheet beside the story now (1024 to 1279 px, with a drawer or Timing open). */
  readonly sheet: boolean;
  /** The map pane's way back below 1024 px: to the story, closing what was opened from it. */
  readonly back: () => void;
}

/** Whether the map pane is a sheet beside the story: 1024 to 1279 px, the story shown, a drawer or Timing open. */
export function sheetShown(input: Pick<NarrowDrawersInput, "wide" | "segmented" | "mapOpen" | "open">): boolean {
  return !input.wide && input.segmented && !input.mapOpen && input.open;
}

/** On a narrow pane transition, an open drawer or Timing owns focus, not the map's way back. */
export function mapFocusTarget(input: Pick<NarrowDrawersInput, "wide" | "segmented" | "mapOpen" | "open"> & {
  readonly wasOpen: boolean; readonly nodeSelected: boolean;
}): "drawer" | "back" | "opener" | undefined {
  if (input.wide || input.segmented || input.mapOpen === input.wasOpen) return undefined;
  if (input.mapOpen) return input.open ? "drawer" : "back";
  return input.nodeSelected ? undefined : "opener";
}

export function useNarrowDrawers(input: NarrowDrawersInput): NarrowDrawers {
  const { wide, segmented, mapOpen, setMapOpen, open, close } = input;
  // Below 1024 px: opened while the story showed, so the map's place was taken for it, and given back once it closes.
  const fromStory = useRef(false);
  const mapShown = useRef(mapOpen);
  mapShown.current = mapOpen;
  useEffect(() => {
    if (wide || segmented) {
      // Wider again: what took the map's place for it is beside the story again (a sheet from 1024, the map's at 1280).
      if (fromStory.current) { fromStory.current = false; setMapOpen(false); }
      return;
    }
    if (open && !mapShown.current) { fromStory.current = true; setMapOpen(true); }
    if (!open && fromStory.current) { fromStory.current = false; setMapOpen(false); }
  }, [wide, segmented, open, setMapOpen]);
  const back = useCallback(() => {
    fromStory.current = false;
    setMapOpen(false);
    if (open) close();
  }, [open, close, setMapOpen]);
  return { sheet: sheetShown({ wide, segmented, mapOpen, open }), back };
}
