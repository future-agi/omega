// A ⋯ menu opens at fixed coordinates in the window, from its ⋯'s box, kept 8 px inside the window's edges: right-aligned to
// the ⋯ (from its left edge when that would cross the window's left edge), below it when it fits, else above, else as high as
// fits, cut to the window (and scrolled inside itself) only when it is taller than the window. No scroll box limits it.
import { describe, expect, it } from "vitest";
import { menuPlace } from "./menu-place.js";

const phone = { width: 390, height: 844 };
const wide = { width: 1440, height: 900 };

describe("where a ⋯ menu opens", () => {
  it("keeps a menu wider than the room to the right of its ⋯ inside a 390 px window", () => {
    // The rail's ⋯ at x 269 on a phone: a 220 px menu from its left edge would end at 489.
    const rail = menuPlace({ left: 269, right: 313, top: 64, bottom: 108 }, { width: 220, height: 100 }, phone);
    expect(rail.left).toBeGreaterThanOrEqual(8);
    expect(rail.left + 220).toBeLessThanOrEqual(390 - 8);
    // Neither edge of the ⋯ leaves room: clamped to the window.
    const wider = menuPlace({ left: 150, right: 194, top: 64, bottom: 108 }, { width: 300, height: 100 }, phone);
    expect(wider.left).toBe(390 - 8 - 300);
    // A ⋯ near the window's left edge: from the ⋯'s left edge, not past the window's.
    expect(menuPlace({ left: 170, right: 202, top: 64, bottom: 96 }, { width: 220, height: 100 }, wide).left).toBe(170);
  });

  it("is placed in the window, not limited by a short scroll box around its ⋯", () => {
    // A 232 px menu from a ⋯ in a 166 px list: whole, below the ⋯, without a cut height.
    expect(menuPlace({ left: 330, right: 374, top: 300, bottom: 344 }, { width: 220, height: 232 }, phone))
      .toEqual({ left: 154, top: 346 });
    // Near the window's bottom: above the ⋯.
    expect(menuPlace({ left: 330, right: 374, top: 760, bottom: 804 }, { width: 220, height: 232 }, phone))
      .toEqual({ left: 154, top: 760 - 2 - 232 });
    // No room on either side: as low as it fits whole.
    expect(menuPlace({ left: 330, right: 374, top: 100, bottom: 144 }, { width: 220, height: 232 }, { width: 390, height: 300 }))
      .toEqual({ left: 154, top: 300 - 8 - 232 });
    // Taller than the window: cut to it, and scrolled inside itself.
    expect(menuPlace({ left: 330, right: 374, top: 100, bottom: 144 }, { width: 220, height: 900 }, phone))
      .toEqual({ left: 154, top: 8, maxHeight: 844 - 16 });
  });

  it("caps an upward menu above its trigger and clears a rail footer ceiling when capAbove is set", () => {
    const shortPhone = { width: 390, height: 260 };
    // Short viewport: menu exceeds room above trigger, so it stays above with maxHeight = trigger.top - 2.
    expect(menuPlace({ left: 176, right: 220, top: 168, bottom: 212 }, { width: 187, height: 230 }, shortPhone, 2, 8, { capAbove: true, ceiling: 214 }))
      .toEqual({ left: 33, top: 0, maxHeight: 166 });
    // Even taller than the viewport: still capped to the room above the trigger.
    expect(menuPlace({ left: 176, right: 220, top: 168, bottom: 212 }, { width: 187, height: 280 }, shortPhone, 2, 8, { capAbove: true, ceiling: 214 }))
      .toEqual({ left: 33, top: 0, maxHeight: 166 });
    // Fits between y=0 and trigger.top - 2: opens whole above without capping height.
    expect(menuPlace({ left: 176, right: 220, top: 235, bottom: 258 }, { width: 187, height: 230 }, shortPhone, 2, 8, { capAbove: true, ceiling: 240 }))
      .toEqual({ left: 33, top: 3 });
    // Ceiling above trigger.top - 2: capped to the footer ceiling.
    expect(menuPlace({ left: 176, right: 220, top: 220, bottom: 264 }, { width: 187, height: 230 }, shortPhone, 2, 8, { capAbove: true, ceiling: 214 }))
      .toEqual({ left: 33, top: 0, maxHeight: 214 });
    // Zero room above: clamps maxHeight to 0.
    expect(menuPlace({ left: 176, right: 220, top: 0, bottom: 44 }, { width: 187, height: 230 }, shortPhone, 2, 8, { capAbove: true, ceiling: 214 }))
      .toEqual({ left: 33, top: 0, maxHeight: 0 });
    // Standard desktop and tall phone viewports keep opening whole above without a cap.
    expect(menuPlace({ left: 192, right: 220, top: 775, bottom: 803 }, { width: 170, height: 175 }, wide, 2, 8, { capAbove: true, ceiling: 818 }))
      .toEqual({ left: 50, top: 598 });
    expect(menuPlace({ left: 176, right: 220, top: 680, bottom: 724 }, { width: 170, height: 230 }, phone, 2, 8, { capAbove: true, ceiling: 727 }))
      .toEqual({ left: 50, top: 448 });
  });
});
