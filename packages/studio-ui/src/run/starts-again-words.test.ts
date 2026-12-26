// What a person reads at Continue of a Python graph's run that was cut off, and when Continue is offered once the question has its answer.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StudioInterrupt, StudioRunView } from "@omega/studio-protocol/client";
import { expect, it, vi } from "vitest";
import { ComposerBar } from "../input/ComposerBar.js";
import { startsAgainWords } from "./continue-words.js";
import { awaitsBridgeAnswer } from "./status.js";

const reached = (id: string, ...next: string[]) => ({
  id,
  phase: "after_superstep",
  nextNodeIds: next,
  state: { bridge: { entryId: "graph", sdkCheckpoint: { checkpointId: `sdk-${id}` } } },
});
const waits = (id: string) => ({
  id,
  phase: "waiting",
  nextNodeIds: ["agent"],
  state: { bridge: { entryId: "graph", pause: { kind: "interrupt" } } },
});
const view = (checkpoints: readonly object[], status = "interrupted") =>
  ({ status, checkpoints }) as unknown as StudioRunView;
const title = (id: string) => id;

it("names the step that starts again, also when the run still stands at its question", () => {
  const words =
    "The step ask starts again from its beginning; what it already did outside the graph can happen a second time.";
  expect(
    startsAgainWords(view([reached("a", "ask"), waits("w"), reached("b", "ask")]), title),
  ).toBe(words);
  expect(startsAgainWords(view([reached("a", "ask"), waits("w")]), title)).toBe(words);
  expect(startsAgainWords(view([reached("a", "left", "right")]), title)).toBe(
    "The steps left and right start again from their beginning; what they already did outside the graph can happen a second time.",
  );
});

it("says nothing where no step of a Python graph starts again", () => {
  expect(startsAgainWords(undefined, title)).toBeUndefined();
  expect(startsAgainWords(view([reached("a", "ask")], "running"), title)).toBeUndefined();
  expect(startsAgainWords(view([reached("a")]), title)).toBeUndefined();
  expect(startsAgainWords(view([{ ...reached("a", "ask"), state: {} }]), title)).toBeUndefined();
});

it("stands above Continue in the bar", () => {
  vi.stubGlobal("window", {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  const html = renderToStaticMarkup(
    createElement(ComposerBar, {
      agent: "Graph",
      phase: {
        kind: "interrupted",
        during: "ask",
        cause: undefined,
        startsAgain: "The step ask starts again.",
      },
      onCancel: vi.fn(),
      onContinue: vi.fn(),
      busy: false,
      problem: undefined,
    }),
  );
  vi.unstubAllGlobals();
  expect(html).toContain("The step ask starts again.");
  expect(html.indexOf("starts again")).toBeLessThan(html.indexOf(">Continue<"));
});

it("offers Continue at a question that has its answer, and not at one without", () => {
  const cut = view([reached("a", "ask"), waits("w")]);
  const row = (checkpointId: string, resolution: object | null) =>
    ({ checkpointId, resolution }) as unknown as StudioInterrupt;
  expect(awaitsBridgeAnswer(cut)).toBe(true);
  expect(awaitsBridgeAnswer(cut, [row("w", null), row("before", { decision: "answer" })])).toBe(
    true,
  );
  expect(awaitsBridgeAnswer(cut, [row("w", { decision: "answer" })])).toBe(false);
});
