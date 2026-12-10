import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { BreakdownTable } from "./BreakdownTable.js";
import { breakdownTotalRow, sortRows, type MonitorRow, type MonitorRowSort } from "./monitor-model.js";
import { MonitorSheet } from "./MonitorSheet.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./useRunAnalytics.js", () => ({ useRunAnalytics: () => ({ load: { kind: "ready", query: fixture.window, data: fixture }, retry: vi.fn() }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));
vi.mock("../runs/RunsSheet.js", () => ({ RunsSheet: ({ close, drill }: { close: () => void; drill: unknown }) =>
  <button type="button" data-testid="runs-stub" data-drill={JSON.stringify(drill)} onClick={close}>Back to Monitor</button> }));

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;
const row = (key: string, runs = 1, errors = 0, feedback: MonitorRow["feedback"] = []): MonitorRow => ({
  key, runs, errors, finished: runs, errorRate: errors / runs, maxMs: 2400, tokensIn: 200, tokensOut: 30,
  costUsd: 0.05, unpricedCalls: 0, feedback
});
const markup = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
const phoneRows = (html: string) => Array.from(html.matchAll(/<li[^>]*>(.*?)<\/li>/g), ([, body]) => {
  const [visible, detail] = body!.split("<details");
  return { visible, detail };
});
const visibleText = (html: string | undefined) => html?.replace(/<[^>]*>/g, "");

function tableProps(rows: readonly MonitorRow[]) { return { rows, by: "entry" as const, groupsCutBuckets: 0 }; }

describe("Monitor breakdown table", () => {
  it("keeps all column headers sticky within the bounded scrolling region", () => {
    const host = new ActionHost(() => <BreakdownTable {...tableProps([row("triage")])} onViewRuns={vi.fn()} />);
    const html = markup(host);
    const heads = html.match(/<th scope="col"[^>]*>/g) ?? [];
    expect(heads).toHaveLength(10);
    expect(heads.every((head) => /position:sticky/.test(head) && /top:0/.test(head))).toBe(true);
    expect(controls(host.tree, "monitor-table")[0]!.props).toMatchObject({ style: { overflowX: "auto", overflowY: "auto" } });
    expect(html).toContain("Max latency");
    expect(html).toContain("Slowest run in the window");
    host.unmount();
  });

  it("uses the window totals in its footer rather than adding the visible groups", () => {
    const host = new ActionHost(() => <BreakdownTable {...tableProps([row("first-model", 6), row("other-model", 5)])}
      by="model" total={breakdownTotalRow({ ...fixture.total, runs: 8, errors: 2, finished: 5, errorRate: 0.4 })} />);
    const footer = /<tfoot>(.*?)<\/tfoot>/.exec(markup(host))?.[1];
    expect(footer).toMatch(/<th[^>]*>Total<\/th>\s*<td[^>]*>8<\/td>/);
    expect(visibleText(footer)).toContain("40% (2 of 5)");
    expect(footer).toContain("helpfulness");
    host.unmount();
  });

  it("sorts Feedback by the number of scores and puts groups without scores last in either direction", () => {
    const rows = [row("none"), row("few", 1, 0, [{ key: "quality", mean: 9, count: 2 }]),
      row("many", 1, 0, [{ key: "quality", mean: 1, count: 3 }, { key: "helpfulness", mean: 0, count: 1 }])];
    expect(sortRows(rows, { column: "feedback", descending: true }).map(({ key }) => key)).toEqual(["many", "few", "none"]);
    expect(sortRows(rows, { column: "feedback", descending: false }).map(({ key }) => key)).toEqual(["few", "many", "none"]);
    let sort: MonitorRowSort | undefined;
    const host = new ActionHost(() => <BreakdownTable {...tableProps(rows)} sort={sort}
      onSort={(column) => { sort = { column, descending: true }; }} onPick={vi.fn()} />);
    click(host, "monitor-table-sort-feedback");
    expect(controls(host.tree, "monitor-row-pick").map((pick) => (pick.props as { "data-key"?: string })["data-key"])).toEqual(["many", "few", "none"]);
    expect(markup(host)).toMatch(/<th[^>]*aria-sort="descending"[^>]*><button[^>]*>Feedback/);
    host.unmount();
  });

  it("shows 20 sorted rows at a time and drops the button when all rows fit", () => {
    const host = new ActionHost(() => <BreakdownTable {...tableProps(Array.from({ length: 45 }, (_, at) => row(`entry-${at}`, at + 1)))}
      sort={{ column: "runs", descending: true }} onPick={vi.fn()} />);
    const groups = () => controls(host.tree, "monitor-row-pick").map((pick) => (pick.props as { "data-key"?: string })["data-key"]);
    expect(groups()).toHaveLength(20);
    expect(groups()[0]).toBe("entry-44");
    expect(markup(host)).toContain("Show 20 more");
    click(host, "monitor-table-more");
    expect(groups()).toHaveLength(40);
    expect(markup(host)).toContain("Show 5 more");
    click(host, "monitor-table-more");
    expect(groups()).toHaveLength(45);
    expect(controls(host.tree, "monitor-table-more")).toHaveLength(0);
    host.unmount();
  });

  it("keeps the accessible caption before phone rows and breaks model names only after colons or slashes", () => {
    const host = new ActionHost(() => <BreakdownTable {...tableProps([row("vertex-maas:zai-org/glm-5-maas")])} by="model" narrow onPick={vi.fn()} />);
    const html = markup(host);
    expect(html.indexOf('id="monitor-table-caption"')).toBeLessThan(html.indexOf('data-testid="monitor-table"'));
    expect(html).toMatch(/<div[^>]+data-testid="monitor-table"[^>]+aria-labelledby="monitor-table-caption"/);
    expect(html).toMatch(/vertex-maas:<\/span><wbr\/><span[^>]*>zai-org\/<\/span><wbr\/><span[^>]*>glm-5-maas<\/span>/);
    expect(html.match(/white-space:nowrap[^>]*>(?:vertex-maas:|zai-org\/|glm-5-maas)/g)).toHaveLength(3);
    host.unmount();
  });

  it("puts the default run count and View runs beside each phone group and keeps other metrics in row details", () => {
    const onViewRuns = vi.fn();
    const host = new ActionHost(() => <BreakdownTable {...tableProps([row("review", 4, 3), row("triage")])}
      narrow total={breakdownTotalRow(fixture.total)} onPick={vi.fn()} onViewRuns={onViewRuns} />);
    const html = markup(host);
    const [review, triage] = phoneRows(html);
    const { visible, detail } = review!;
    expect(visibleText(visible)).toContain("Runs 4");
    expect(visibleText(triage!.visible)).toContain("Runs 1");
    expect(visible).toMatch(/data-testid="monitor-row-pick".*data-testid="monitor-row-runs"[^>]*>View runs<\/button>/);
    expect(visible).not.toContain('data-testid="monitor-row-errors"');
    expect(visible).not.toContain("Max latency");
    expect(detail).toMatch(/<summary[^>]*aria-label="Metrics for review"[^>]*>Metrics<\/summary>/);
    expect(detail).toMatch(/<dt[^>]*>Runs<\/dt><dd[^>]*>4<\/dd><dt[^>]*>Errors<\/dt><dd[^>]*>3<\/dd>/);
    expect(detail?.split("</details>")[0]).not.toContain('data-testid="monitor-row-errors"');
    expect(detail).toMatch(/<\/details>.*aria-label="View 3 errors for review"[^>]*>View 3 errors<\/button>/);
    expect(detail).toContain("Max latency");
    expect(html).toMatch(/>Total<.*<dt[^>]*>Runs<\/dt><dd[^>]*>2<\/dd>/);
    click(host, "monitor-row-runs");
    click(host, "monitor-row-errors");
    expect(onViewRuns.mock.calls.map((args) => args.slice(0, 2))).toEqual([["review", false], ["review", true]]);
    host.unmount();
  });

  it("shows error counts while sorting by errors and puts the error drill in the collapsed phone row", () => {
    const onViewRuns = vi.fn();
    let sort: MonitorRowSort | undefined;
    const host = new ActionHost(() => <BreakdownTable {...tableProps([row("triage", 12), row("review", 4, 3)])}
      narrow sort={sort} onSort={(column, descending = true) => { sort = { column, descending }; }} onViewRuns={onViewRuns} />);
    change(host, "monitor-table-phone-sort", "errors");
    const [review, triage] = phoneRows(markup(host));
    const { visible, detail } = review!;
    expect(visibleText(visible)).toMatch(/review.*Errors 3/);
    expect(visible).toMatch(/<button[^>]*aria-label="View 3 errors for review"/);
    expect(visible).not.toContain("Runs 4");
    expect(detail).toMatch(/<dt[^>]*>Runs<\/dt><dd[^>]*>4<\/dd><dt[^>]*>Errors<\/dt><dd[^>]*>3<\/dd>/);
    expect(detail).not.toContain('data-testid="monitor-row-errors"');
    expect(visibleText(triage!.visible)).toMatch(/triage.*Errors 0/);
    expect(triage!.visible).not.toContain('data-testid="monitor-row-errors"');
    click(host, "monitor-row-errors");
    expect(onViewRuns).toHaveBeenCalledWith("review", true, undefined);
    host.unmount();
  });

  it.each([
    ["runs", "Runs 4"], ["errorRate", "Error rate 75% · 3 of 4"], ["maxMs", "Max latency 2.4 s"],
    ["tokensIn", "Tokens in 200"], ["tokensOut", "Tokens out 30"], ["cost", "Priced cost $0.05"], ["feedback", "Feedback scores 4"]
  ] as const)("shows the active %s value in a collapsed phone row", (column, cue) => {
    const review = row("review", 4, 3, [{ key: "quality", mean: 9, count: 3 }, { key: "helpfulness", mean: 0, count: 1 }]);
    const { visible, detail } = phoneRows(renderToStaticMarkup(<BreakdownTable {...tableProps([review])}
      narrow sort={{ column, descending: true }} />))[0]!;
    expect(visibleText(visible)).toContain(cue);
    expect(visibleText(visible)).not.toContain("quality 9.00");
    expect(detail).toContain("quality 9.00 (3)");
  });

  it("sorts and pages the phone rows without moving metrics into columns", () => {
    let sort: MonitorRowSort | undefined;
    const host = new ActionHost(() => <BreakdownTable {...tableProps(Array.from({ length: 21 }, (_, at) => row(`entry-${at}`, at + 1, at)))}
      narrow sort={sort} onSort={(column, descending = true) => { sort = { column, descending }; }} onPick={vi.fn()} />);
    const groups = () => controls(host.tree, "monitor-row-pick").map((pick) => (pick.props as { "data-key"?: string })["data-key"]);
    change(host, "monitor-table-phone-sort", "errors");
    expect(groups()[0]).toBe("entry-20");
    click(host, "monitor-table-phone-direction");
    expect(groups()[0]).toBe("entry-0");
    click(host, "monitor-table-more");
    expect(groups()).toHaveLength(21);
    expect(groups().at(-1)).toBe("entry-20");
    expect(controls(host.tree, "monitor-table-more")).toHaveLength(0);
    host.unmount();
    expect(renderToStaticMarkup(<BreakdownTable {...tableProps([])} narrow />)).toContain("No runs in this range");
  });

  it("links each row to its runs and links only nonzero error counts to failed runs", () => {
    const onViewRuns = vi.fn();
    const host = new ActionHost(() => <BreakdownTable {...tableProps([row("review", 4, 3), row("triage")])} onViewRuns={onViewRuns} />);
    expect(controls(host.tree, "monitor-row-runs")).toHaveLength(2);
    expect(controls(host.tree, "monitor-row-errors")).toHaveLength(1);
    click(host, "monitor-row-runs", 1);
    click(host, "monitor-row-errors");
    expect(onViewRuns.mock.calls.map((args) => args.slice(0, 2))).toEqual([["triage", false], ["review", true]]);
    expect(markup(host)).toMatch(/aria-label="View 3 errors for review"[^>]*>3<\/button>/);
    host.unmount();
  });

  it("opens Runs from the Only this banner and returns to the same group in Monitor", async () => {
    await import("../runs/RunsSheet.js");
    const host = new ActionHost(() => <MonitorSheet close={vi.fn()} />);
    await host.settle();
    click(host, "monitor-row-pick");
    expect(markup(host)).toContain("View 1 run");
    const opener = { isConnected: true, focus: vi.fn() };
    const activate = controls(host.tree, "monitor-focus-runs")[0]!.props.onClick as (event: { currentTarget: typeof opener }) => void;
    activate({ currentTarget: opener });
    host.render();
    expect(JSON.parse((controls(host.tree, "runs-stub")[0]!.props as Record<string, unknown>)["data-drill"] as string)).toEqual({ by: "entry", key: "review", errorsOnly: false,
      since: fixture.window.since, until: fixture.window.until });
    expect(markup(host)).toMatch(/class="sheet-backdrop" style="visibility:hidden"/);
    opener.focus.mockClear();
    click(host, "runs-stub");
    expect(controls(host.tree, "runs-stub")).toHaveLength(0);
    expect(markup(host)).toContain("Showing only entry review");
    expect(opener.focus).toHaveBeenCalledWith({ preventScroll: true });
    host.unmount();
  });
});
