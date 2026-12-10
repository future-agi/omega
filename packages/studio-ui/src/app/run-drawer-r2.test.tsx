// @vitest-environment jsdom
// The drawer host gives focus back: what had focus when a drawer opened (the turn's chip, a ⋯ trigger) has it again when
// the drawer closes, if it is still on the page. A drawer can be asked for a run of its own (a chat reply's chip). The
// Subagents panel handles Esc itself (an open row collapses first), so the page's Esc leaves that drawer to it while
// focus is inside it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DrawerProps } from "./registry.js";

vi.mock("./registry.js", async () => {
  const { createElement: h } = await import("react");
  const Drawer = (props: DrawerProps) => h("aside", { className: "drawer", "data-testid": "probe-drawer", "data-run": props.runId ?? "", "data-focus": props.focus ?? "" },
    h("button", { type: "button", "data-testid": "probe-close", onClick: props.close }, "Close"));
  return { STUDIO_DRAWERS: [{ id: "audit", label: "Run record", Drawer }, { id: "subagents", label: "Subagents", Drawer }] };
});

const { RunDrawerHost, useRunDrawer, drawerOwnsEscape } = await import("./run-drawer.js");
type Control = ReturnType<typeof useRunDrawer>;

let root: Root | undefined;
let host: HTMLElement | undefined;
let control: Control | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined; control = undefined;
});

function Page({ withOpener = true }: { readonly withOpener?: boolean }) {
  control = useRunDrawer("run_1");
  return createElement("div", null,
    withOpener ? createElement("button", { type: "button", "data-testid": "opener" }, "Open") : null,
    createElement(RunDrawerHost, { control, entryId: "support", runId: "run_1", threadId: undefined, run: undefined }));
}

async function mount(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(Page)); });
}
const q = (id: string) => host!.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("the drawer host's focus", () => {
  it("gives focus back to what opened the drawer when it closes", async () => {
    await mount();
    q("opener")!.focus();
    await act(async () => { control!.openDrawer("subagents"); });
    q("probe-close")!.focus();
    await act(async () => { q("probe-close")!.click(); });
    expect(q("probe-drawer")).toBeNull();
    expect(document.activeElement).toBe(q("opener"));
  });

  it("gives focus back after a drawer opened by another drawer's request too", async () => {
    await mount();
    q("opener")!.focus();
    await act(async () => { control!.openDrawer("audit", "receipt_1"); });
    expect(q("probe-drawer")!.getAttribute("data-focus")).toBe("receipt_1");
    q("probe-close")!.focus();
    await act(async () => { control!.close(); });
    expect(document.activeElement).toBe(q("opener"));
  });

  it("leaves focus alone when the opener is gone from the page", async () => {
    await mount();
    q("opener")!.focus();
    await act(async () => { control!.openDrawer("subagents"); });
    await act(async () => { root!.render(createElement(Page, { withOpener: false })); });
    q("probe-close")!.focus();
    await act(async () => { control!.close(); });
    expect(q("opener")).toBeNull();
    expect(document.activeElement).not.toBeNull();
  });

  it("opens a drawer about a run it is asked for", async () => {
    await mount();
    await act(async () => { control!.openDrawer("subagents", "sess_2", "run_9"); });
    expect(q("probe-drawer")!.getAttribute("data-run")).toBe("run_9");
    expect(q("probe-drawer")!.getAttribute("data-focus")).toBe("sess_2");
  });
});

describe("Esc and the Subagents drawer", () => {
  it("the Subagents panel owns Esc while focus is inside it; the page closes other drawers", async () => {
    await mount();
    await act(async () => { control!.openDrawer("subagents"); });
    const inside = q("probe-close")!;
    expect(drawerOwnsEscape("subagents", inside)).toBe(true);
    expect(drawerOwnsEscape("subagents", document.body)).toBe(false);
    expect(drawerOwnsEscape("subagents", null)).toBe(false);
    expect(drawerOwnsEscape("audit", inside)).toBe(false);
  });
});
