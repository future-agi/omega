// The phone's Now at strip reads an approval a person rejected as Rejected, as the map and the story's rows do, not Failed.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NowAtStrip } from "./now-at.js";

describe("Now at strip after a rejection", () => {
  it("says Rejected for the approval step a person rejected", () => {
    const html = renderToStaticMarkup(<NowAtStrip at={{ nodeId: "refund", name: "Refund", status: "failed" }} rejected={new Set(["refund"])} open={() => undefined} />);
    expect(html).toContain(">Rejected<");
    expect(html).not.toContain("Failed");
  });

  it("still says Failed for a step that failed for its own reason", () => {
    const html = renderToStaticMarkup(<NowAtStrip at={{ nodeId: "settle", name: "Settle", status: "failed" }} rejected={new Set(["refund"])} open={() => undefined} />);
    expect(html).toContain(">Failed<");
  });
});
