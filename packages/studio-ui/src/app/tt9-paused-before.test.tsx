// The phone's strip names a paused run by the step it waits before: "Paused before: Final", not "Now at: Final".
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NowAtStrip } from "./now-at.js";

const titleOf = (html: string): string => /title="([^"]*)"/.exec(html)?.[1] ?? "";

describe("Now at strip for a paused run", () => {
  it("says Paused before the step when the run is paused", () => {
    const html = renderToStaticMarkup(<NowAtStrip at={{ nodeId: "final", name: "Final", status: "done" }} run={{ status: "paused", view: undefined }} open={() => undefined} />);
    expect(html).toContain("Paused before: <strong>Final</strong>");
    expect(html).not.toContain("Now at");
    expect(titleOf(html)).toContain("Paused before: Final");
  });

  it("says Paused before the step when the step is paused and no run is given", () => {
    const html = renderToStaticMarkup(<NowAtStrip at={{ nodeId: "final", name: "Final", status: "paused" }} open={() => undefined} />);
    expect(html).toContain("Paused before: <strong>Final</strong>");
    expect(html).not.toContain("Now at");
    expect(titleOf(html)).toContain("Paused before: Final");
  });

  it("keeps Now at for a running run", () => {
    const html = renderToStaticMarkup(<NowAtStrip at={{ nodeId: "final", name: "Final", status: "running" }} run={{ status: "running", view: undefined }} open={() => undefined} />);
    expect(html).toContain("Now at: <strong>Final</strong>");
    expect(titleOf(html)).toContain("Now at: Final");
  });
});
