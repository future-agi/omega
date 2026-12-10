// @vitest-environment jsdom
// Below 1024 px the run record (a drawer in the map pane) takes focus when it opens: the pane's own head, canvas and
// message box (.map-run, the map's way to run) are not the drawer, so focus does not land in the box behind the record.
import { describe, expect, it } from "vitest";
import { mapDrawerSurface } from "./map-drawer-surface.js";

function pane(html: string): HTMLDivElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
}

describe("the map pane's drawer surface", () => {
  it("skips the map head, the map's message box and the canvas", () => {
    const host = pane('<div class="map-head"></div><form class="map-run"><textarea></textarea></form><div class="map-view"></div><aside class="drawer" role="dialog"></aside>');
    expect(mapDrawerSurface(host)?.tagName).toBe("ASIDE");
  });
  it("finds nothing while no drawer is open", () => {
    expect(mapDrawerSurface(pane('<div class="map-head"></div><form class="map-run"></form><div class="map-view"></div>'))).toBeNull();
  });
});
