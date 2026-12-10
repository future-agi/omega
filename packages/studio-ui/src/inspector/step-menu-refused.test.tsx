// A step's ⋯ menu item the caller's list refuses: in the one refusal look the Runs row menu uses (aria-disabled, menu-refused, its
// reason a refused-note line inside its own row), a click selects nothing and leaves the menu open; a live item selects and closes.
// The row stacks its label and its reason in one column, so a reason that wraps stays inside its own row and never runs over a
// neighbour. Node-only markup and CSS text checks; not browser layout evidence.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { StepMenu, type StepMenuItem } from "./StepMenu.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../story/TurnMenu.js", () => ({ menuRoom: () => undefined, opensUpward: () => false }));

const REASON = "Your role can't add runs to review queues";
let host: ActionHost | undefined;
beforeEach(() => { vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn() }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });
function open(items: readonly StepMenuItem[]) {
  host = new ActionHost(() => <StepMenu items={items} />);
  click(host, "step-menu");
  return host;
}
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");

describe("a step's ⋯ menu says a refused item the way the Runs row menu does", () => {
  it("a refused item is aria-disabled in the menu-refused look, its reason a refused-note inside its own row", () => {
    const select = vi.fn();
    const page = open([{ id: "add-to-queue", label: "Add to review queue…", testId: "step-add-to-queue", select, reason: REASON }]);
    const item = controls(page.tree, "step-add-to-queue")[0]!;
    const props = item.props as Record<string, unknown>;
    expect(props["aria-disabled"]).toBe(true);
    expect(String(props.className)).toContain("menu-refused");
    const markup = decode(renderToStaticMarkup(item));
    expect(markup).toMatch(/<span[^>]*class="[^"]*refused-note[^"]*"[^>]*>Your role can't add runs to review queues<\/span><\/button>$/);
  });
  it("a click on a refused item selects nothing and leaves the menu open", () => {
    const select = vi.fn();
    const page = open([{ id: "add-to-queue", label: "Add to review queue…", testId: "step-add-to-queue", select, reason: REASON }]);
    click(page, "step-add-to-queue");
    expect(select).not.toHaveBeenCalled();
    expect((controls(page.tree, "step-menu")[0]!.props as Record<string, unknown>)["aria-expanded"]).toBe(true);
  });
  it("a live item selects and closes the menu", () => {
    const select = vi.fn();
    const page = open([{ id: "add-to-queue", label: "Add to review queue…", testId: "step-add-to-queue", select }]);
    click(page, "step-add-to-queue");
    expect(select).toHaveBeenCalledOnce();
    expect((controls(page.tree, "step-menu")[0]!.props as Record<string, unknown>)["aria-expanded"]).toBe(false);
  });
  it("a refused row stacks its label and reason in one column, with no fixed height, so a wrapped reason never overlaps a neighbour", () => {
    const css = readFileSync(new URL("./inspector.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.step-menu \.turn-menu-item\.menu-refused\s*\{[^}]*flex-direction:\s*column/);
    expect(css).not.toMatch(/\.step-menu[^{]*\{[^}]*\bheight:\s*\d/);
  });
});
