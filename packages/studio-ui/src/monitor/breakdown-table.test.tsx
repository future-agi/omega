// The Monitor's breakdown table: one row per group, with the grouping named in the caption and first column, cost to two
// decimals with the exact figure on hover and in words for screen readers, feedback per key, and a box that scrolls sideways inside itself on a phone.
// Rows are built here by hand so the table is checked on its own, not through the analytics model that feeds it.
import { Children, isValidElement, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { STUDIO_RUN_ANALYTICS_MAX_GROUPS } from "@omega/studio-protocol/client";
import { describe, expect, it, vi } from "vitest";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { BreakdownTable } from "./BreakdownTable.js";
import type { MonitorRow } from "./monitor-model.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

type Props = {
  children?: ReactNode; className?: string; title?: string; style?: CSSProperties; scope?: string; colSpan?: number;
  id?: string; role?: string; tabIndex?: number; "aria-label"?: string; "data-testid"?: string;
};

function row(overrides: Partial<MonitorRow> = {}): MonitorRow {
  return {
    key: "support-agent", runs: 2, errors: 1, finished: 2, errorRate: 0.5, maxMs: 1200, tokensIn: 1234, tokensOut: 43,
    costUsd: 0.0006, unpricedCalls: 1,
    feedback: [{ key: "helpfulness", count: 2, mean: 0.5 }, { key: "sentiment", count: 2, mean: -0.5 }],
    ...overrides
  };
}
function elements(node: ReactNode, match: (element: ReactElement<Props>) => boolean): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<Props>(child)) return;
    if (typeof child.type === "function") {
      const host = new ActionHost(() => child);
      found.push(...elements(host.tree, match));
      host.unmount();
      return;
    }
    if (match(child)) found.push(child);
    found.push(...elements(child.props.children, match));
  });
  return found;
}
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return isValidElement<Props>(node) ? text(node.props.children) : "";
}
const table = (rows: readonly MonitorRow[], by: "entry" | "model" | "status" = "entry", groupsCutBuckets = 0, narrow?: boolean) =>
  <BreakdownTable rows={rows} by={by} groupsCutBuckets={groupsCutBuckets} narrow={narrow} />;
const bodyCells = (tree: ReactNode) => elements(tree, (el) => el.type === "tr").slice(1)
  .map((tr) => elements(tr.props.children, (el) => el.type === "td" || el.type === "th"));

describe("BreakdownTable", () => {
  it("names the grouping in the region label, caption and first column, then the fixed numeric columns", () => {
    for (const [by, label] of [["entry", "Entry"], ["model", "Model"], ["status", "Status"]] as const) {
      const tree = table([row()], by);
      const box = elements(tree, (el) => el.props["data-testid"] === "monitor-table");
      expect(box).toHaveLength(1);
      expect(box[0]!.props.role).toBe("region");
      expect(box[0]!.props["aria-label"]).toBe(`Breakdown by ${by}`);
      expect(text(elements(tree, (el) => el.props.id === "monitor-table-caption")[0]!.props.children)).toMatch(new RegExp(`by ${by}`, "i"));
      const heads = elements(tree, (el) => el.type === "th" && el.props.scope === "col");
      expect(heads.map((head) => text(head.props.children))).toEqual(
        [label, "Runs", "Errors", "Error rate", "Max latency", "Tokens in", "Tokens out", "Cost", "Feedback"]);
    }
  });

  it("keeps the wide table in a focusable scrolling region and fits phone rows without horizontal scrolling", () => {
    const wide = elements(table([row()]), (el) => el.props["data-testid"] === "monitor-table")[0]!;
    expect(wide.props.tabIndex).toBe(0);
    expect(wide.props.className).toBe("monitor-table-box");
    expect(wide.props.style?.overflowX).toBe("auto");
    expect(wide.props.style?.maxWidth).toBe("100%");
    const phone = elements(table([row()], "entry", 0, true), (el) => el.props["data-testid"] === "monitor-table")[0]!;
    expect(phone.props.role).toBe("region");
    expect(phone.props.style?.overflowX).not.toBe("auto");
    expect(elements(phone, (el) => el.type === "table")).toHaveLength(0);
  });

  it("puts each group in a row header and uses finished runs as the visible rate denominator", () => {
    const [cells] = bodyCells(table([row({ runs: 3 })]));
    expect(cells![0]!.type).toBe("th");
    expect(cells![0]!.props.scope).toBe("row");
    expect(cells!.map((cell) => text(cell.props.children)).slice(0, 7)).toEqual(
      ["support-agent", "3", "1", "50% (1 of 2)", "1.2 s", "1,234", "43"]);
  });

  it("shows cost to two decimals with the exact figure as its title, and how many calls had no price", () => {
    const [cells] = bodyCells(table([row()]));
    const cost = cells![7]!;
    const shown = elements(cost.props.children, (el) => el.props.title !== undefined);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.props.title).toBe("$0.0006");
    expect(text(shown[0]!.props.children)).toBe("<$0.01");
    const spoken = elements(cost.props.children, (el) => el.props.className === "sr-only");
    expect(spoken.map((el) => text(el.props.children))).toEqual([" (exact $0.0006)"]);
    const unpriced = elements(cost.props.children, (el) => text(el.props.children) === "+1 unpriced");
    expect(unpriced).toHaveLength(1);
    expect(unpriced[0]!.props.className).toContain("muted");

    const [priced] = bodyCells(table([row({ costUsd: 0.123456, unpricedCalls: 0 })]));
    expect(text(priced![7]!.props.children)).toBe("$0.12 (exact $0.123456)");
    expect(elements(priced![7]!.props.children, (el) => el.props.className === "sr-only").map((el) => text(el.props.children))).toEqual([" (exact $0.123456)"]);
    expect(elements(priced![7]!.props.children, (el) => el.props.title !== undefined)[0]!.props.title).toBe("$0.123456");
    expect(text(priced![7]!.props.children)).not.toContain("unpriced");

    const [none] = bodyCells(table([row({ costUsd: null, unpricedCalls: 3 })]));
    expect(text(none![7]!.props.children)).toContain("—");
    expect(text(none![7]!.props.children)).toContain("+3 unpriced");
    expect(text(none![7]!.props.children)).not.toContain("exact");
  });

  it("lists feedback per key as the mean to two decimals and the count", () => {
    const [cells] = bodyCells(table([row()]));
    const markup = renderToStaticMarkup(<>{cells![8]}</>);
    expect(markup).toContain("helpfulness 0.50 (2)");
    expect(markup).toContain("sentiment -0.50 (2)");
    const [none] = bodyCells(table([row({ feedback: [] })]));
    expect(text(none![8]!.props.children)).toBe("—");
  });

  it("says in words when there is no error rate because nothing finished", () => {
    const [cells] = bodyCells(table([row({ runs: 1, errors: 0, finished: 0, errorRate: null })]));
    expect(text(cells![3]!.props.children)).toMatch(/^—/);
    expect(text(cells![3]!.props.children)).toMatch(/no finished runs/i);
  });

  it("right-aligns every number column with tabular figures", () => {
    const tree = table([row()]);
    const heads = elements(tree, (el) => el.type === "th" && el.props.scope === "col");
    for (const head of heads.slice(1, 8)) expect(head.props.style?.textAlign).toBe("right");
    const [cells] = bodyCells(tree);
    for (const cell of cells!.slice(1, 8)) {
      expect(cell.props.style?.textAlign).toBe("right");
      expect(cell.props.style?.fontVariantNumeric).toBe("tabular-nums");
    }
  });

  it("keeps the header and says there are no runs when there are no rows", () => {
    const tree = table([]);
    const markup = renderToStaticMarkup(tree);
    expect(markup).toContain("No runs in this range");
    expect(markup).toContain('aria-labelledby="monitor-table-caption"');
    const cells = bodyCells(tree);
    expect(cells).toHaveLength(1);
    expect(cells[0]![0]!.props.colSpan).toBe(9);
  });

  it("notes under the table how many buckets had more groups than the server kept", () => {
    const kept = `The server keeps the ${String(STUDIO_RUN_ANALYTICS_MAX_GROUPS)} groups with the most runs in each bucket`;
    expect(renderToStaticMarkup(table([row()]))).not.toContain(kept);
    const one = renderToStaticMarkup(table([row()], "entry", 1));
    expect(one).toContain(`${kept}; 1 bucket had more, so these rows leave some groups out.`);
    const many = renderToStaticMarkup(table([row()], "model", 3));
    expect(many).toContain("3 buckets had more");
    expect(many.indexOf(kept)).toBeGreaterThan(many.indexOf("</table>"));
  });

  it("names the server's placeholder groups in words and keeps the key it sent as the title", () => {
    const tree = table([row({ key: "(unknown)" }), row({ key: "(none)" }), row({ key: "(unnamed)" }), row({ key: "small-model" })], "model");
    const heads = bodyCells(tree).map((cells) => cells[0]!);
    expect(heads.map((head) => text(head.props.children))).toEqual(["Totals not readable", "No model recorded", "Unnamed model", "small-model"]);
    const titled = heads.map((head) => elements(head.props.children, (el) => el.props.title !== undefined).map((el) => el.props.title));
    expect(titled).toEqual([["(unknown)"], ["(none)"], ["(unnamed)"], ["small-model"]]);
    const [entry] = bodyCells(table([row({ key: "(none)" })], "entry"));
    expect(text(entry![0]!.props.children)).toBe("No entry");
    const [status] = bodyCells(table([row({ key: "succeeded" })], "status"));
    expect(text(status![0]!.props.children)).toBe("succeeded");
  });

  it("says, when grouped by model, that a run with several models counts under each with that model's share", () => {
    const note = "A run that used more than one model is counted under each, with only that model's tokens and cost, " +
      "so the rows can add up to more runs than the total.";
    const markup = renderToStaticMarkup(table([row()], "model")).replaceAll("&#x27;", "'");
    expect(markup).toContain(note);
    expect(markup.indexOf(note)).toBeGreaterThan(markup.indexOf("</table>"));
    // The table points to the note, so it is read with the table.
    const box = elements(table([row()], "model"), (el) => el.type === "table")[0]!;
    expect((box.props as { "aria-describedby"?: string })["aria-describedby"]).toBe("monitor-table-model-note");
    expect(markup).toContain('id="monitor-table-model-note"');
    for (const by of ["entry", "status"] as const) {
      expect(renderToStaticMarkup(table([row()], by))).not.toContain("more than one model");
      expect((elements(table([row()], by), (el) => el.type === "table")[0]!.props as { "aria-describedby"?: string })["aria-describedby"]).toBeUndefined();
    }
  });

  it("keeps rows in the order given", () => {
    const tree = table([row({ key: "b", runs: 5 }), row({ key: "a", runs: 1 })]);
    expect(bodyCells(tree).map((cells) => text(cells[0]!.props.children))).toEqual(["b", "a"]);
  });
});
