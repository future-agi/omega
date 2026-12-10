// @vitest-environment jsdom
// `subagent=<sessionId>` on a route with a run opens the Subagents drawer at that session (DrawerProps.focus). Closing the
// drawer takes `subagent` out of the URL (replacing the entry, so Back does not reopen it); a route without a run waits.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GraphRoute } from "../router/routes.js";
import type { DrawerProps } from "./registry.js";

vi.mock("./registry.js", async () => {
  const { createElement: h } = await import("react");
  const Drawer = (props: DrawerProps) => h("aside", { "data-testid": "probe-drawer", "data-run": props.runId ?? "", "data-focus": props.focus ?? "" },
    h("button", { type: "button", "data-testid": "probe-close", onClick: props.close }, "Close"));
  return { STUDIO_DRAWERS: [{ id: "subagents", label: "Subagents", Drawer }] };
});

const { RunDrawerHost, useRunDrawer } = await import("./run-drawer.js");
const { useSubagentDeepLink } = await import("./subagent-link.js");

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

const navigate = vi.fn();
function Page({ route }: { readonly route: GraphRoute }) {
  const drawers = useRunDrawer(route.runId);
  useSubagentDeepLink({ route, runId: route.runId, drawers, navigate });
  return createElement(RunDrawerHost, { control: drawers, entryId: "support", runId: route.runId, threadId: undefined, run: undefined });
}
async function mount(route: GraphRoute): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(Page, { route })); });
}
const drawer = () => host!.querySelector<HTMLElement>('[data-testid="probe-drawer"]');

describe("a subagent deep link", () => {
  it("opens the Subagents drawer at the session, and closing it takes `subagent` out of the URL", async () => {
    navigate.mockReset();
    const route: GraphRoute = { kind: "thread", threadId: "thread_1", runId: "run_7", xray: 0, subagent: "sess_2" };
    await mount(route);
    expect(drawer()).not.toBeNull();
    expect(drawer()!.getAttribute("data-run")).toBe("run_7");
    expect(drawer()!.getAttribute("data-focus")).toBe("sess_2");
    expect(navigate).not.toHaveBeenCalled();
    await act(async () => { host!.querySelector<HTMLElement>('[data-testid="probe-close"]')!.click(); });
    expect(drawer()).toBeNull();
    expect(navigate).toHaveBeenCalledTimes(1);
    const [next, options] = navigate.mock.calls[0]!;
    expect(next).toMatchObject({ kind: "thread", threadId: "thread_1", runId: "run_7" });
    expect(next.subagent).toBeUndefined();
    expect(options).toEqual({ replace: true });
  });

  it("waits for a run before it opens", async () => {
    navigate.mockReset();
    await mount({ kind: "thread", threadId: "thread_1", runId: undefined, xray: 0, subagent: "sess_2" });
    expect(drawer()).toBeNull();
    await act(async () => { root!.render(createElement(Page, { route: { kind: "thread", threadId: "thread_1", runId: "run_7", xray: 0, subagent: "sess_2" } })); });
    expect(drawer()!.getAttribute("data-focus")).toBe("sess_2");
  });

  it("does nothing without `subagent`", async () => {
    navigate.mockReset();
    await mount({ kind: "entry", entryId: "support", runId: "run_7", xray: 0 });
    expect(drawer()).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });
});
