// What a state editor's "Step to edit" calls a step: its declared label where the graph has one, else its id in words
// (fork-name.ts stepWords). One source for the fork panel and the Edit state pickers, so a step has one name in both.

import type { StudioGraphDocument } from "@omega/studio-protocol/client";
import { stepWords } from "./fork-name.js";

/** "Count the visits" (the graph's label for `counter`), else "Counter". */
export function stepLabel(graph: StudioGraphDocument | undefined, id: string): string {
  const declared = (graph?.nodes ?? []).find((node) => node.id === id)?.label;
  return typeof declared === "string" && declared.trim() !== "" ? declared : stepWords(id);
}
