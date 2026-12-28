// @vitest-environment jsdom
// The reasoning effort chosen for an agent stays over a reload, and Chat and Graph share it, as they share the model.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StudioReasoningEffort } from "@omega/studio-protocol/client";

type Choice = readonly [
  StudioReasoningEffort | undefined,
  (effort: StudioReasoningEffort | undefined) => void,
];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A page opened now: its modules start anew, the browser's storage is what it was. */
async function page(entryId = "support") {
  vi.resetModules();
  const [{ act, createElement }, { createRoot }, { useEffortChoice }] = await Promise.all([
    import("react"),
    import("react-dom/client"),
    import("./effort-choice.js"),
  ]);
  const views: Choice[] = [];
  const Page = () => {
    views[0] = useEffortChoice(entryId);
    return createElement(Other);
  };
  const Other = () => {
    views[1] = useEffortChoice(entryId);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Page)));
  return {
    chat: () => views[0]![0],
    graph: () => views[1]![0],
    choose: (effort: StudioReasoningEffort | undefined) => act(() => views[0]![1](effort)),
    close: () => act(() => root.unmount()),
  };
}

it("is shared by Chat and Graph, stays over a reload, and belongs to one agent", async () => {
  const first = await page();
  expect(first.chat()).toBeUndefined();
  first.choose("high");
  expect([first.chat(), first.graph()]).toEqual(["high", "high"]);
  first.close();
  const again = await page();
  expect(again.chat()).toBe("high");
  again.choose(undefined);
  again.close();
  expect((await page()).chat()).toBeUndefined();
  window.localStorage.setItem("omega-studio-effort:support", "low");
  expect((await page("other")).chat()).toBeUndefined();
}, 30_000);

it("does not take a level it does not know", async () => {
  window.localStorage.setItem("omega-studio-effort:support", "extreme");
  expect((await page()).chat()).toBeUndefined();
}, 30_000);
