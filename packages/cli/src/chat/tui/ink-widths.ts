/** Ink and React count the signs of a text as the rest of the chat does (cell-width.ts), also when the terminal says it later. */
import { countWith } from "ink";
import { useSyncExternalStore } from "react";
import {
  asCounted,
  asWritten,
  followWideSigns,
  widthVersion,
  type WideSigns,
} from "../cell-width.js";

function tellInk(signs: WideSigns | undefined): void {
  countWith(signs === undefined ? undefined : { asCounted, asWritten, isTold: signs.isTold });
}

export function inkCountsWideSigns(): void {
  followWideSigns(tellInk);
}

/** For what cuts, pads or draws by the width of signs: it is drawn again when the terminal says how wide they are. */
export const useSignWidths = (): number => useSyncExternalStore(followWideSigns, widthVersion);
