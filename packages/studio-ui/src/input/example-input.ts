// An example input a graph declares, for its JSON box to start from (one concern, pure): the first of the entry's
// `examples` that is JSON an object or a list, since that is a whole input; a plain sentence is the card's, not the box's.

import type { Json } from "../state/json-patch.js";

export function exampleInput(examples: readonly string[] | undefined): Json | undefined {
  for (const example of examples ?? []) {
    try {
      const value = JSON.parse(example) as Json;
      if (typeof value === "object" && value !== null) return value;
    } catch { /* a sentence, not JSON */ }
  }
  return undefined;
}
