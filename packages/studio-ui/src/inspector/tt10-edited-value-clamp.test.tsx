// A long edited value on the step page is clamped with Show all, as a saved point's long values are, so a 470-character
// value does not fill the step page; Show less folds it again. A short value is shown whole, with no button.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { EditedValue } from "./StepView.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });

describe("an edited value on the step page", () => {
  const long = `${"word ".repeat(92)}tail-end`;

  it("clamps a 470-character value with Show all, and Show less folds it again", () => {
    expect(long.length).toBeGreaterThanOrEqual(460);
    host = new ActionHost(() => <EditedValue label="title" text={long} />);
    const shown = () => renderToStaticMarkup(<>{host!.tree}</>);
    expect(shown()).toContain('class="edit-mark"');
    expect(shown()).not.toContain("tail-end");
    const more = () => controls(host!.tree, "step-edited-more")[0]!;
    const props = () => more().props as Record<string, unknown>;
    expect(props()["aria-expanded"]).toBe(false);
    expect(props()["aria-label"]).toBe("Show all of the edited title");
    expect(more().props.children).toBe("Show all");
    click(host, "step-edited-more");
    expect(shown()).toContain("tail-end");
    expect(more().props.children).toBe("Show less");
    click(host, "step-edited-more");
    expect(shown()).not.toContain("tail-end");
  });

  it("shows a short value whole, with no Show all", () => {
    const markup = renderToStaticMarkup(<EditedValue label="title" text="New title" />);
    expect(markup).toBe('<mark class="edit-mark">New title</mark>');
  });
});
