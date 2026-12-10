import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ContinueFromHere } from "./ContinueFromHere.js";
import { runFromView } from "./run-model.js";
import { checkpoint, runView, step } from "../graph/map-test-runs.js";

const model = (status: "paused" | "succeeded" | "interrupted") => runFromView(runView(status, [step("input", "input", 0, "hi")], [checkpoint(0, ["input"], [], ["route"])]));

describe("Continue from here in the step view", () => {
  it("is offered on a paused run", () => {
    const html = renderToStaticMarkup(<ContinueFromHere run={model("paused")} onContinue={vi.fn()} busy={false} />);
    expect(html).toContain("Continue from here");
    expect(html).toContain('data-testid="step-continue"');
  });
  it("is a note with no second Continue when the bar under the turns has it", () => {
    const html = renderToStaticMarkup(<ContinueFromHere run={model("paused")} onContinue={vi.fn()} busy={false} inBar />);
    expect(html).toContain("Paused here.");
    expect(html).toContain("Continue below");
    expect(html).not.toContain("<button");
  });
  it("is not offered on a finished run or without a way to continue", () => {
    expect(renderToStaticMarkup(<ContinueFromHere run={model("succeeded")} onContinue={vi.fn()} busy={false} />)).toBe("");
    expect(renderToStaticMarkup(<ContinueFromHere run={model("paused")} onContinue={undefined} busy={false} />)).toBe("");
  });
});
