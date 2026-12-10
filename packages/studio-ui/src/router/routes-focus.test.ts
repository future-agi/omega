import { describe, expect, it } from "vitest";
import { parseRoute, routeHash, sameRoute, withoutSelection, type GraphRoute } from "./routes.js";

const route: GraphRoute = { kind: "thread", threadId: "thread", runId: "run", step: 3, nodeId: "selected", tab: "about", view: "graph", xray: 16,
  focusId: "parent:child /&?#雪" };

describe("graph focus routes", () => {
  it("focus and xray=16 survive URL round-trip separately from the selected node", () => {
    expect(routeHash(route)).toContain("focus=parent%3Achild+%2F%26%3F%23%E9%9B%AA");
    expect(parseRoute(routeHash(route))).toEqual(route);
    expect(parseRoute("#/e/entry?focus=parent%3Achild&node=selected&xray=9"))
      .toMatchObject({ kind: "entry", focusId: "parent:child", nodeId: "selected", xray: 9 });
    expect(sameRoute(route, { ...route, focusId: "sibling" })).toBe(false);
  });

  it("clearing node selection does not discard graph focus", () => {
    expect(parseRoute(routeHash(withoutSelection(route)))).toMatchObject({ focusId: route.focusId, nodeId: undefined, step: undefined, xray: 16, runId: "run" });
  });

  it("absent or empty focus leaves Root and xray outside the supported depth is refused", () => {
    expect(parseRoute("#/e/entry?focus=")).toMatchObject({ focusId: undefined, xray: 0 });
    expect(routeHash({ kind: "entry", entryId: "entry", runId: undefined, xray: 0 })).toBe("#/e/entry");
    for (const depth of ["17", "-1", "1.5", "NaN"]) expect(parseRoute(`#/e/entry?xray=${depth}`)).toMatchObject({ xray: 0 });
  });
});
