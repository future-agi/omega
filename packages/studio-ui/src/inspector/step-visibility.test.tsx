// The narrow map retains the story in a hidden column. Route and visibility may commit separately;
// the existing title-focus effect must run when that column is revealed, not just when the node changes.
// ActionHost runs the real hooks; only DOM focus is a stand-in (native coverage: mobile-panels.e2e.test.ts).
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { StepView, type StepViewProps } from "./StepView.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({ connection: { info: { capabilities: [] } } })
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("../presets/NodeGear.js", () => ({ NodeGear: () => null, useHasNodeGear: () => false }));

function elements(tree: ReactNode): ReactElement[] {
  return Children.toArray(tree).flatMap((child) => isValidElement<{ children?: ReactNode }>(child) ? [child, ...elements(child.props.children)] : []);
}

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });

function mount(initiallyVisible: boolean | undefined) {
  let visible = initiallyVisible;
  let nodeId = "route";
  let active: "map" | "title" | "composer" = "map";
  const title = { focus: vi.fn((_options?: FocusOptions) => { if (visible !== false) active = "title"; }) };
  function Probe(): null {
    // The intersection keeps this test typechecked on the RED tree, before the optional prop exists.
    const props: StepViewProps & { readonly visible?: boolean } = {
      run: undefined, graph: undefined, nodeId, stepIndex: undefined, entryId: "router", readOnly: true,
      where: undefined, close() {}, openFork: undefined, ...(visible === undefined ? {} : { visible })
    };
    const page = StepView(props);
    if (typeof page.type !== "function") throw new Error("Expected the step page");
    // No run means no TryCallView. Render the real StepPage hooks, but not its unrelated DOM-only leaves.
    const tree = (page.type as (props: unknown) => ReactElement)(page.props);
    const heading = elements(tree).find((element) => element.props["data-testid"] === "step-view-title");
    if (heading === undefined) throw new Error("Missing step title");
    const ref = (heading as unknown as { readonly ref: { current: HTMLHeadingElement | null } }).ref;
    ref.current = title as unknown as HTMLHeadingElement;
    return null;
  }
  host = new ActionHost(() => createElement(Probe));
  return {
    title,
    active: () => active,
    reveal: () => { visible = true; host!.render(); },
    hide: () => { visible = false; active = "map"; host!.render(); },
    select: (id: string) => { nodeId = id; host!.render(); },
    type: () => { active = "composer"; host!.render(); }
  };
}

describe("step inspection focus when the story column is revealed", () => {
  it("focuses a node opened while the narrow story was hidden once the story becomes visible", () => {
    const view = mount(false);
    expect(view.active()).toBe("map");
    view.reveal();
    expect(view.active()).toBe("title");
    expect(view.title.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  });

  it("focuses the same retained node after Map returns to Conversation without stealing later typing", () => {
    const view = mount(true);
    expect(view.active()).toBe("title");
    view.hide();
    expect(view.active()).toBe("map");
    view.reveal();
    expect(view.active()).toBe("title");
    expect(view.title.focus).toHaveBeenCalledTimes(2);
    view.type();
    expect(view.active()).toBe("composer");
    expect(view.title.focus).toHaveBeenCalledTimes(2);
  });

  it("does not try to focus a newly selected node behind the map", () => {
    const view = mount(true);
    view.hide();
    view.select("charge");
    expect(view.active()).toBe("map");
    expect(view.title.focus).toHaveBeenCalledTimes(1);
    view.reveal();
    expect(view.active()).toBe("title");
    expect(view.title.focus).toHaveBeenCalledTimes(2);
  });

  it("keeps initial and changed-node focus for desktop and standalone step views", () => {
    const view = mount(undefined);
    expect(view.active()).toBe("title");
    expect(view.title.focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    view.type();
    expect(view.active()).toBe("composer");
    view.select("charge");
    expect(view.active()).toBe("title");
    expect(view.title.focus).toHaveBeenCalledTimes(2);
  });
});
