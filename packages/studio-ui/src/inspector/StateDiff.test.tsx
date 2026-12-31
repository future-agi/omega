import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { StateDiff } from "./StateDiff.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const opened = (props: Omit<ComponentProps<typeof StateDiff>, "shown">): string => renderToStaticMarkup(<StateDiff {...props} shown />);

describe("What changed", () => {
  it("shows nothing until it is opened from the step's menu, then every value that changed", () => {
    const items = Array.from({ length: 12 }, (_, index) => index);
    let shown = false;
    host = new ActionHost(() => <StateDiff before={{ nodes: {}, steps: items }} after={{ nodes: { draft: items }, steps: [...items, 12] }} shown={shown} />);
    expect(renderToStaticMarkup(<>{host.tree}</>)).toBe("");
    shown = true;
    host.render();
    expect(renderToStaticMarkup(host.tree)).toContain("What changed in this step");
    expect(controls(host.tree, "state-diff-row")).toHaveLength(2);
    expect(controls(host.tree, "state-diff-toggle")).toHaveLength(1);
    shown = false;
    host.render();
    expect(controls(host.tree, "state-diff-value")).toHaveLength(0);
    expect(controls(host.tree, "state-diff-toggle")).toHaveLength(0);
  });

  it("labels additions, removals and changes with before and after JSON", () => {
    const html = opened({ before: { removed: null, changed: 1 }, after: { added: false, changed: 2 } });
    expect(html).toContain("What changed");
    for (const word of ["Added", "Removed", "Changed", "Before", "After", "null", "false"]) expect(html).toContain(word);
    expect(html).toContain('aria-label="Before changed">1</pre>');
    expect(html).toContain('aria-label="After changed">2</pre>');
    expect(html).not.toContain("Show all");
  });

  it("names the value inside a long state that a step added, and repeats nothing that stayed as it was", () => {
    const kept = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`step_${index}`, { content: `kept ${index}` }]));
    const steps = Object.keys(kept);
    const html = opened({ before: { nodes: kept, steps }, after: { nodes: { ...kept, extract: { total: 129 } }, steps: [...steps, "extract"] } });
    expect(html.match(/data-testid="state-diff-row"/g)).toHaveLength(2);
    expect(html).toContain(">nodes.extract</code> · Added");
    expect(html).toContain('{\n  &quot;total&quot;: 129\n}');
    expect(html).toContain(">steps[12]</code> · Added");
    expect(html).not.toContain("kept");
    expect(html).not.toContain("Show all");
  });

  it("shows a value that changed inside another as JSON before and after", () => {
    const html = opened({ before: { nested: { count: { a: 1 } } }, after: { nested: { count: [2] } } });
    expect(html).toContain('{\n  &quot;a&quot;: 1\n}');
    expect(html).toContain("[\n  2\n]");
    expect(html).not.toContain("[object Object]");
    expect(html.match(/data-testid="state-diff-row"/g)).toHaveLength(1);
  });

  it("uses a quiet no-change sentence instead of an empty section for equal states", () => {
    const html = renderToStaticMarkup(<StateDiff before={{ a: [1] }} after={{ a: [1] }} shown={false} />);
    expect(html).toContain("No state change in this step.");
    expect(html).not.toContain("What changed");
    expect(html).not.toContain("<section");
  });

  it("says the first checkpoint has no comparison instead of claiming every key was added", () => {
    const html = renderToStaticMarkup(<StateDiff before={undefined} after={{ answer: 42 }} shown={false} />);
    expect(html).toContain("No previous saved point to compare.");
    expect(html).not.toContain("Added");
    expect(html).not.toContain("What changed");
    expect(html).not.toContain("No state change");
  });

  it("collapses each JSON value after ten lines and Show all reveals and re-collapses it", () => {
    const items = Array.from({ length: 12 }, (_, index) => index);
    host = new ActionHost(() => <StateDiff before={{ items: null }} after={{ items }} shown />);
    const text = JSON.stringify(items, null, 2);
    const shown = () => controls(host!.tree, "state-diff-value")[1]!.props.children;
    expect(shown()).toBe(text.split("\n").slice(0, 10).join("\n"));
    expect(controls(host.tree, "state-diff-toggle")).toHaveLength(1);
    expect(renderToStaticMarkup(<>{host.tree}</>)).toContain('aria-expanded="false"');
    click(host, "state-diff-toggle");
    expect(shown()).toBe(text);
    expect(controls(host.tree, "state-diff-toggle")[0]!.props.children).toBe("Show less");
    click(host, "state-diff-toggle");
    expect(shown()).toBe(text.split("\n").slice(0, 10).join("\n"));
  });

  it("does not collapse exactly ten JSON lines", () => {
    const html = opened({ before: { items: null }, after: { items: Array.from({ length: 8 }, (_, index) => index) } });
    expect(html).not.toContain("Show all");
    expect(html).toContain("  7\n]");
  });

  it("resets the expanded values when the displayed checkpoint changes", () => {
    let checkpoint = "first";
    host = new ActionHost(() => <StateDiff key={checkpoint} before={{ items: null }} after={{ items: Array.from({ length: 12 }, (_, index) => index) }} shown />);
    click(host, "state-diff-toggle");
    expect(controls(host.tree, "state-diff-toggle")[0]!.props.children).toBe("Show less");
    checkpoint = "second";
    host.render();
    expect(renderToStaticMarkup(host.tree)).toContain('aria-expanded="false"');
    expect(controls(host.tree, "state-diff-toggle")[0]!.props.children).toBe("Show all");
  });

  it("escapes state keys and values rather than rendering their HTML", () => {
    const html = opened({ before: {}, after: { "<script>": "<img src=x onerror=alert(1)> & \"quoted\"" } });
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&amp;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
  });
});
