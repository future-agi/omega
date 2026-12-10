// A turn's ⋯ menu that holds more items than its room scrolls inside it; the part shown ends on an item's edge, so no
// item is cut through the middle (grade C reconciliation: the 390 turn menu, 25 items, was cut mid-item) and the menu
// says that more follow below. A menu that fits keeps all its room.
import { describe, expect, it } from "vitest";
import { wholeItemsRoom } from "./TurnMenu.js";

/** Node-only geometry fixture: a list of `count` items `height` px tall under a 4 px padding, and a divider after the 3rd. */
function list(count: number, height = 32): HTMLElement {
  const items = Array.from({ length: count }, (_, index) => ({ offsetTop: 4 + index * height + (index >= 3 ? 9 : 0), offsetHeight: height }));
  const scrollHeight = 4 + count * height + (count > 3 ? 9 : 0) + 4;
  return { scrollHeight, querySelectorAll: () => items } as unknown as HTMLElement;
}

describe("the turn menu's room ends on an item's edge", () => {
  it("cuts a 25-item menu after the last item that fits whole", () => {
    // Items end at 36, 68, 100, then (after the divider) 141, 173, ... 333, 365: 333 is the last edge at or under 350.
    expect(wholeItemsRoom(list(25), 350)).toBe(333);
  });

  it("keeps an item that ends exactly at the room", () => {
    expect(wholeItemsRoom(list(25), 333)).toBe(333);
  });

  it("keeps all the room for a menu that fits", () => {
    expect(wholeItemsRoom(list(4), 400)).toBe(400);
  });

  it("measures nothing without a list or a room", () => {
    expect(wholeItemsRoom(null, 300)).toBe(300);
    expect(wholeItemsRoom(list(25), undefined)).toBeUndefined();
  });
});
