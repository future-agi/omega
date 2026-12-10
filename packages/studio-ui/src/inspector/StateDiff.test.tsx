import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { StateDiff } from "./StateDiff.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const opened = (props: ComponentProps<typeof StateDiff>): string => {
  host = new ActionHost(() => <StateDiff {...props} />);
  click(host, "state-diff-disclosure");
  return renderToStaticMarkup(host.tree);
};

describe("What changed", () => {
  it("keeps all per-key controls unmounted behind one collapsed disclosure at rest", () => {
    const items = Array.from({ length: 12 }, (_, index) => index);
    host = new ActionHost(() => <StateDiff before={{ nodes: [], steps: items }} after={{ nodes: items, steps: [...items, 12] }} />);
    const html = renderToStaticMarkup(host.tree);
    expect(html).toContain("What changed in this step");
    expect(html.match(/<button\b/g)).toHaveLength(1);
    expect(html).toContain('aria-expanded="false"');
    expect(controls(host.tree, "state-diff-row")).toHaveLength(0);
    expect(controls(host.tree, "state-diff-toggle")).toHaveLength(0);
    click(host, "state-diff-disclosure");
    expect(controls(host.tree, "state-diff-row")).toHaveLength(2);
    expect(controls(host.tree, "state-diff-toggle")).toHaveLength(3);
    click(host, "state-diff-disclosure");
    expect(controls(host.tree, "state-diff-value")).toHaveLength(0);
    expect(controls(host.tree, "state-diff-toggle")).toHaveLength(0);
  });

  it("labels additions, removals and changes with before and after JSON", () => {
    const html = opened({ before: { removed: null, changed: 1 }, after: { added: false, changed: 2 } });
    expect(html).toContain("What changed");
    for (const word of ["Added", "Removed", "Changed", "Before", "After", "Not present", "null", "false"]) expect(html).toContain(word);
    expect(html).toContain('aria-label="Before changed">1</pre>');
    expect(html).toContain('aria-label="After changed">2</pre>');
    expect(html).not.toContain("Show all");
  });

  it("shows nested values as JSON rather than object coercions or nested diffs", () => {
    const html = opened({ before: { nested: { count: 1 } }, after: { nested: { count: 2 } } });
    expect(html).toContain('{\n  &quot;count&quot;: 1\n}');
    expect(html).toContain('{\n  &quot;count&quot;: 2\n}');
    expect(html).not.toContain("[object Object]");
    expect(html.match(/data-testid="state-diff-row"/g)).toHaveLength(1);
  });

  it("uses a quiet no-change sentence instead of an empty section for equal states", () => {
    const html = renderToStaticMarkup(<StateDiff before={{ a: [1] }} after={{ a: [1] }} />);
    expect(html).toContain("No state change in this step.");
    expect(html).not.toContain("What changed");
    expect(html).not.toContain("<section");
  });

  it("says the first checkpoint has no comparison instead of claiming every key was added", () => {
    const html = renderToStaticMarkup(<StateDiff before={undefined} after={{ answer: 42 }} />);
    expect(html).toContain("No previous saved point to compare.");
    expect(html).not.toContain("Added");
    expect(html).not.toContain("What changed");
    expect(html).not.toContain("No state change");
  });

  it("collapses each JSON value after ten lines and Show all reveals and re-collapses it", () => {
    const items = Array.from({ length: 12 }, (_, index) => index);
    host = new ActionHost(() => <StateDiff before={{ items: [] }} after={{ items }} />);
    click(host, "state-diff-disclosure");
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
    const html = opened({ before: { items: [] }, after: { items: Array.from({ length: 8 }, (_, index) => index) } });
    expect(html).not.toContain("Show all");
    expect(html).toContain("  7\n]");
  });

  it("resets the disclosure and expanded values when the displayed checkpoint changes", () => {
    let checkpoint = "first";
    host = new ActionHost(() => <StateDiff key={checkpoint} before={{ items: [] }} after={{ items: Array.from({ length: 12 }, (_, index) => index) }} />);
    click(host, "state-diff-disclosure");
    click(host, "state-diff-toggle");
    checkpoint = "second";
    host.render();
    expect(controls(host.tree, "state-diff-toggle")).toHaveLength(0);
    expect(renderToStaticMarkup(host.tree)).toContain('aria-expanded="false"');
    click(host, "state-diff-disclosure");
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
