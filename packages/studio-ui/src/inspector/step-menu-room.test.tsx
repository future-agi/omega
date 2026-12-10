// Node-only geometry/callback regression using the existing hook host, not browser layout evidence.
import { Children, isValidElement, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { menuRoom } from "../story/TurnMenu.js";
import { StepMenu, type StepMenuItem } from "./StepMenu.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

function rect(top: number, bottom: number): DOMRect {
  return { top, bottom, left: 0, right: 32, x: 0, y: top, width: 32, height: bottom - top, toJSON: () => ({ top, bottom }) };
}
function geometry(top: number, bottom: number, paneTop: number, paneBottom: number) {
  const pane: Pick<Element, "getBoundingClientRect"> = {
    getBoundingClientRect: () => rect(paneTop, paneBottom)
  };
  const focus = vi.fn<HTMLButtonElement["focus"]>();
  const fixture: Pick<HTMLButtonElement, "getBoundingClientRect" | "closest" | "focus"> = {
    getBoundingClientRect: () => rect(top, bottom),
    closest: vi.fn<HTMLButtonElement["closest"]>().mockReturnValue(pane as Element),
    focus
  };
  // ActionHost does not mount DOM nodes; attach only the typed methods the component reads.
  return { button: fixture as HTMLButtonElement, focus };
}

type MenuProps = { children?: ReactNode; role?: string; "data-up"?: boolean; style?: CSSProperties };
function menus(tree: ReactNode): ReactElement<MenuProps>[] {
  return Children.toArray(tree).flatMap((child) => {
    if (!isValidElement<MenuProps>(child)) return [];
    return [...(child.props.role === "menu" ? [child] : []), ...menus(child.props.children)];
  });
}

const items: readonly StepMenuItem[] = [
  { id: "raw", label: "Show raw events", testId: "step-raw", select: () => undefined }
];
let host: ActionHost | undefined;
function mount(button: HTMLButtonElement) {
  const page = new ActionHost(() => <StepMenu items={items} />);
  host = page;
  const trigger = controls(page.tree, "step-menu")[0] as ReactElement & { ref: { current: HTMLButtonElement | null } };
  trigger.ref.current = button;
  return page;
}

beforeEach(() => {
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { innerHeight: 900 } satisfies Pick<Window, "innerHeight">);
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("step menu room", () => {
  it.each([
    { position: "near the top", top: 100, bottom: 132, paneTop: 64, paneBottom: 760, up: false, room: 620 },
    { position: "near the bottom", top: 700, bottom: 732, paneTop: 64, paneBottom: 760, up: true, room: 628 },
    { position: "near the top of a short pane", top: 108, bottom: 140, paneTop: 100, paneBottom: 220, up: false, room: 72 },
    { position: "near the bottom of a short pane", top: 180, bottom: 212, paneTop: 100, paneBottom: 220, up: true, room: 72 },
    { position: "in a pane with no room below", top: 100, bottom: 132, paneTop: 100, paneBottom: 140, up: false, room: 0 },
    { position: "in a pane with no room above", top: 108, bottom: 140, paneTop: 100, paneBottom: 140, up: true, room: 0 }
  ])("bounds the rendered menu $position by menuRoom and scrolls overflow", ({ top, bottom, paneTop, paneBottom, up, room }) => {
    const { button } = geometry(top, bottom, paneTop, paneBottom);
    const page = mount(button);
    expect(menus(page.tree)).toHaveLength(0);
    click(page, "step-menu");
    const rendered = menus(page.tree);
    expect(rendered).toHaveLength(1);
    const menu = rendered[0]!;
    expect(menu.props["data-up"]).toBe(up);
    expect(menu.props.style?.maxHeight).toBe(menuRoom(button, up));
    expect(menu.props.style?.maxHeight).toBe(room);
    expect(menu.props.style?.overflowY).toBe("auto");
  });

  it("still closes only the menu on Escape and returns focus to its trigger", () => {
    const { button, focus } = geometry(180, 212, 100, 220);
    const page = mount(button);
    click(page, "step-menu");
    expect(menus(page.tree)).toHaveLength(1);
    const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
    const stopPropagation = vi.spyOn(escape, "stopPropagation");
    document.dispatchEvent(escape);
    page.render();
    expect(menus(page.tree)).toHaveLength(0);
    expect(controls(page.tree, "step-menu")).toHaveLength(1);
    expect(escape.defaultPrevented).toBe(true);
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
  });
});
