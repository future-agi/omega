// A set pause point's words sit on the card's top edge (STUDIO-10X §6.5 "every mark on the top edge", §6.10; carried
// finding S1-r9: "⏸ after" sat across the BOTTOM edge): one chip, "⏸ before", "⏸ after" or "⏸ before · after", and a
// side the run is paused at now is left to the card's own mark (said once).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { breakpointRules, type BreakpointSet } from "./breakpoint-rules.js";
import { BreakpointDots, BreakpointsScope, topEdgeSides, type BreakpointsValue } from "./Breakpoints.js";

const graph = {
  kind: "workflow", entryNodeIds: ["input"],
  nodes: [{ id: "input", parentId: null }, { id: "route", parentId: null }, { id: "final", parentId: null }],
  edges: [{ source: "input", parentId: null }, { source: "route", parentId: null }]
} as never;

const value = (set: BreakpointSet): BreakpointsValue => ({ set, rules: breakpointRules(graph), toggle: () => undefined, sendable: () => undefined });
const render = (set: BreakpointSet, paused?: "before" | "after") => renderToStaticMarkup(
  <BreakpointsScope value={value(set)}><BreakpointDots nodeId="route" name="Route" paused={paused} /></BreakpointsScope>
);
const words = (html: string) => [...html.matchAll(/<span class="bp-word" data-testid="pause-word" data-side="([a-z]+)"[^>]*>([^<]*)<\/span>/g)].map((match) => [match[1], match[2]]);

describe("a set pause point's words on the card", () => {
  it("describes a selected dot as saved, not as proof this run will pause", () => {
    const html = render({ before: ["route"], after: [] });
    expect(html).toContain("Saved for next run");
    expect(html).not.toContain("Pausing before Route");
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Remove the pause before Route");
  });

  it("are one chip on the top edge: before, after, or both in order", () => {
    expect(words(render({ before: ["route"], after: [] }))).toEqual([["before", "⏸ before"]]);
    expect(words(render({ before: [], after: ["route"] }))).toEqual([["after", "⏸ after"]]);
    expect(words(render({ before: ["route"], after: ["route"] }))).toEqual([["both", "⏸ before · after"]]);
    expect(words(render({ before: [], after: [] }))).toEqual([]);
    // Never a word of its own per edge: the bottom edge has no word class any more.
    expect(render({ before: ["route"], after: ["route"] })).not.toMatch(/bp-word-(before|after)/);
  });

  it("leave the side the run is paused at to the card's mark, and say the other", () => {
    expect(words(render({ before: ["route"], after: ["route"] }, "before"))).toEqual([["after", "⏸ after"]]);
    expect(words(render({ before: ["route"], after: [] }, "before"))).toEqual([]);
  });

  it("names both sides of a terminal step but never a point on a missing step", () => {
    const rules = value({ before: ["input", "final"], after: ["final", "route", "removed"] });
    expect(topEdgeSides(rules, "removed", undefined)).toEqual([]);
    expect(topEdgeSides(rules, "input", undefined)).toEqual(["before"]);
    expect(topEdgeSides(rules, "final", undefined)).toEqual(["before", "after"]);
    expect(topEdgeSides(rules, "route", undefined)).toEqual(["after"]);
  });
});
