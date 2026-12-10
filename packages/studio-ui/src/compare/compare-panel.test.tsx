import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { ComparePanel } from "./ComparePanel.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const before = { answer: "old", nested: { keep: 1, change: "a" }, same: [1, 2], other: true };
const after = { answer: "new", nested: { keep: 1, change: "b" }, same: [1, 2], other: true };
let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const mount = (props: Partial<Parameters<typeof ComparePanel>[0]> = {}) => {
  host = new ActionHost(() => <ComparePanel from={{ label: "Original" }} to={{ label: "Fork: edited at Input" }} before={before} after={after} testPrefix="panel" {...props} />);
  return host;
};
const html = () => renderToStaticMarkup(<>{host!.tree}</>);

describe("the compare panel", () => {
  it("names both ends and the changed paths, and highlights each changed value", () => {
    mount();
    const text = html();
    expect(text).toContain("From: Original");
    expect(text).toContain("To: Fork: edited at Input");
    expect(text).toContain("2 fields changed");
    expect(controls(host!.tree, "panel-row").map((row) => renderToStaticMarkup(row).match(/<code>([^<]*)<\/code>/)?.[1])).toEqual(["answer", "nested.change"]);
    expect(text.match(/data-changed="true"/g)).toHaveLength(4);
  });

  it("folds the unchanged fields behind a toggle that says how many there are", () => {
    mount();
    expect(html()).not.toContain("nested.keep");
    const toggle = renderToStaticMarkup(<>{controls(host!.tree, "panel-unchanged-toggle")}</>);
    expect(toggle).toContain("Show 4 unchanged fields");
    expect(toggle).toContain('aria-expanded="false"');
    click(host!, "panel-unchanged-toggle");
    expect(html()).toContain("nested.keep");
    expect(html()).toContain("same[0]");
    expect(renderToStaticMarkup(<>{controls(host!.tree, "panel-unchanged-toggle")}</>)).toContain("Hide 4 unchanged fields");
  });

  it("offers no toggle when every field changed and says when nothing did", () => {
    mount({ before: { a: 1 }, after: { a: 2 } });
    expect(controls(host!.tree, "panel-unchanged-toggle")).toHaveLength(0);
    host!.unmount();
    mount({ before: { a: 1 }, after: { a: 1 } });
    expect(html()).toContain("No fields changed.");
    expect(html()).toContain("Show 1 unchanged field");
    expect(html()).not.toContain("Show 1 unchanged fields");
  });

  it("swaps the sides on request", () => {
    const swap = vi.fn();
    mount({ onSwap: swap });
    click(host!, "panel-swap");
    expect(swap).toHaveBeenCalledOnce();
  });

  it("shows markup in a value as text", () => {
    mount({ before: { a: "<img src=x onerror=alert(1)>" }, after: { a: "ok" } });
    expect(html()).not.toContain("<img");
    expect(html()).toContain("&lt;img");
  });

  it("stacks the before and after columns on a narrow screen and keeps every target 44 px tall", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("./compare.css", import.meta.url), "utf8");
    expect(css).toMatch(/@media \(max-width: 640px\)[^}]*\.field-diff-values\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
    expect(css).toMatch(/\.field-diff-toggle[^{]*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/\.compare-panel-swap[^{]*\{[^}]*min-height:\s*44px/);
  });
});

describe("the compare panel in words", () => {
  const words = { nodes: { decide: { id: "run_abc123", traceId: "trace_9", answer: "no" } }, steps: [{ nodeId: "decide", output: { id: "run_abc123" } }] };
  const wordsAfter = { nodes: { decide: { id: "run_def456", traceId: "trace_8", answer: "yes" } }, steps: [{ nodeId: "decide", output: { id: "run_def456" } }] };

  it("reads what changed per step and key, with no internal ids, by default", () => {
    mount({ before: words, after: wordsAfter, words: "checkpoint" });
    const text = html();
    expect(text).toContain("Step &#x27;Decide&#x27;: answer changed from &quot;no&quot; to &quot;yes&quot;");
    expect(text).not.toMatch(/run_abc123|run_def456|trace_9|steps\[|nodes\./);
    expect(controls(host!.tree, "panel-row")).toHaveLength(0);
  });

  it("keeps the raw field diff behind a toggle", () => {
    mount({ before: words, after: wordsAfter, words: "checkpoint" });
    expect(renderToStaticMarkup(<>{controls(host!.tree, "panel-raw-toggle")}</>)).toContain("Show raw changes");
    click(host!, "panel-raw-toggle");
    expect(controls(host!.tree, "panel-row").length).toBeGreaterThan(0);
    expect(html()).toContain("nodes.decide.answer");
    expect(renderToStaticMarkup(<>{controls(host!.tree, "panel-raw-toggle")}</>)).toContain("Hide raw changes");
  });
});
