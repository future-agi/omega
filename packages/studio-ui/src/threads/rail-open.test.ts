// Whether the threads rail starts open (one build): beside the story it is closed by default (STUDIO-10X §6.3, lane
// U2); in Chat, where the rail is how a conversation's branches show, it opens on a window at least 1100 px wide, as
// it did before; either way the viewer's own last choice wins.
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialOpen } from "./ThreadsRail.js";

function fakeWindow(kept: string | null, wide: boolean): void {
  vi.stubGlobal("window", {
    localStorage: { getItem: (key: string) => (key === "omega-studio-threads-rail" ? kept : null) },
    matchMedia: (query: string) => ({ matches: query === "(min-width: 1100px)" && wide })
  });
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("initialOpen", () => {
  it("keeps the rail closed beside the story, whatever the width", () => {
    fakeWindow(null, true);
    expect(initialOpen(false)).toBe(false);
  });

  it("opens Chat's rail on a wide window, never on a narrow one", () => {
    fakeWindow(null, true);
    expect(initialOpen(true)).toBe(true);
    fakeWindow(null, false);
    expect(initialOpen(true)).toBe(false);
  });

  it("follows the viewer's last choice first", () => {
    fakeWindow("closed", true);
    expect(initialOpen(true)).toBe(false);
    fakeWindow("open", false);
    expect(initialOpen(false)).toBe(true);
  });
});
