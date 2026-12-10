// Each card's slot on the map (lane S2-GRAPH, fix round 3): measured content, not a fixed slot; the room a run's status
// line takes kept before it has one; a slot that never shrinks while one run is shown; a new run, mode or opened error
// starting again from what is measured then.
import { describe, expect, it } from "vitest";
import { NODE_HEIGHT } from "./layout.js";
import { holdHeights, RUN_LINE, slotHeight } from "./slot-heights.js";

describe("a card's slot", () => {
  it("is what the card measures, rounded up to 4 px, never under a card that ran (76 px)", () => {
    expect(slotHeight(undefined, false)).toBe(NODE_HEIGHT);
    expect(slotHeight(76, true)).toBe(76);
    // A 1.5 px failed or edited border does not take a larger slot.
    expect(slotHeight(77, true)).toBe(76);
    // A failed step with two lines of error and Show all (76 + 4 + 32 + 16), and one opened to eight lines.
    expect(slotHeight(128, true)).toBe(128);
    expect(slotHeight(76 + 4 + 8 * 16 + 16, true)).toBe(224);
  });

  it("keeps a run's status line on the declared graph, so a run that only adds it moves no card", () => {
    expect(RUN_LINE).toBe(20);
    // A card before a run (56 px) and after (76 px); a two-line name before (74 px) and after (94 px).
    expect(slotHeight(56, false)).toBe(slotHeight(76, true));
    expect(slotHeight(74, false)).toBe(slotHeight(94, true));
    expect(slotHeight(74, false)).toBeGreaterThan(NODE_HEIGHT);
  });

  it("keeps an Expanded list's room for the whole turn", () => {
    expect(slotHeight(76, true, 160)).toBe(160);
    expect(slotHeight(200, true, 160)).toBe(200);
  });
});

describe("the heights held while one run is shown", () => {
  const at = (entries: Array<[string, number]>) => new Map(entries);

  it("never shrink while scrubbing: a failed step's error hidden at an earlier moment keeps its row", () => {
    let held = holdHeights(undefined, "run_1", at([["check", 76], ["plan", 76]]));
    held = holdHeights(held, "run_1", at([["check", 128], ["plan", 76]]));
    expect(held.heights.get("check")).toBe(128);
    // An earlier step selected: check is dimmed back to Not run and measures 76 again.
    held = holdHeights(held, "run_1", at([["check", 76], ["plan", 76]]));
    expect(held.heights.get("check")).toBe(128);
  });

  it("start again for a new run, and a card's first new measurement replaces what the drawing before measured", () => {
    let held = holdHeights(undefined, "run_1", at([["check", 128]]));
    held = holdHeights(held, "run_2", at([["check", 128]]));
    expect(held.heights.get("check"), "until it is measured anew").toBe(128);
    held = holdHeights(held, "run_2", at([["check", 76]]));
    expect(held.heights.get("check"), "the new run's card is shorter: its row closes up").toBe(76);
  });

  it("an error opened then closed (each a new key) grows the card, then gives the room back", () => {
    let held = holdHeights(undefined, "run_1|", at([["check", 128]]));
    held = holdHeights(held, "run_1|check", at([["check", 128]]));
    held = holdHeights(held, "run_1|check", at([["check", 240]]));
    expect(held.heights.get("check")).toBe(240);
    held = holdHeights(held, "run_1|", at([["check", 240]]));
    held = holdHeights(held, "run_1|", at([["check", 128]]));
    expect(held.heights.get("check")).toBe(128);
  });
});
