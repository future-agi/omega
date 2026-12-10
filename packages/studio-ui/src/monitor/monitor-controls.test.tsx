// The Monitor's filters: range presets, a custom since/until in the person's own time, the hour/day switch and the grouping.
// They hand a whole new query up through onChange and refuse, in words next to the control, a window the server would reject
// (since not before until, or more than 1,000 hourly buckets). Busy greys nothing out. Runs in Node on the hook host.
import { renderToStaticMarkup } from "react-dom/server";
import type { CSSProperties, ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { MonitorControls } from "./MonitorControls.js";
import type { MonitorQuery } from "./monitor-model.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

type Props = {
  children?: ReactNode; style?: CSSProperties; type?: string; value?: unknown; disabled?: boolean; role?: string;
  "aria-checked"?: boolean; "aria-busy"?: boolean; "aria-invalid"?: boolean; "data-testid"?: string;
};
const HOUR = 3_600_000, DAY = 24 * HOUR;
const PRESETS = [["24h", DAY, "hour"], ["7d", 7 * DAY, "day"], ["30d", 30 * DAY, "day"]] as const;
const NOW = new Date("2026-05-10T12:20:00.000Z");
const UNTIL = "2026-05-10T13:00:00.000Z";
const MIDNIGHT = "2026-05-11T00:00:00.000Z";
const iso = (ms: number) => new Date(ms).toISOString();
const day24: MonitorQuery = { since: iso(Date.parse(UNTIL) - DAY), until: UNTIL, bucket: "hour", by: "entry", zone: undefined };

let host: ActionHost | undefined;
let onChange = vi.fn<(next: MonitorQuery) => void>();
afterEach(() => { host?.unmount(); host = undefined; onChange = vi.fn(); });

function mount(query: MonitorQuery, options: { busy?: boolean; narrow?: boolean } = {}) {
  host = new ActionHost(() => <MonitorControls query={query} onChange={onChange} now={() => NOW} busy={options.busy ?? false} narrow={options.narrow} />);
  return host;
}
function one(id: string): ReactElement<Props> {
  const found = controls(host!.tree, id) as unknown as ReactElement<Props>[];
  expect(found, `one control ${id}`).toHaveLength(1);
  return found[0]!;
}
function all(node: ReactNode, match: (element: ReactElement<Props>) => boolean): ReactElement<Props>[] {
  const found: ReactElement<Props>[] = [];
  const walk = (child: ReactNode) => {
    if (Array.isArray(child)) { child.forEach(walk); return; }
    if (child === null || typeof child !== "object" || !("props" in child)) return;
    const element = child as ReactElement<Props>;
    if (match(element)) found.push(element);
    walk(element.props.children);
  };
  walk(node);
  return found;
}
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return node !== null && typeof node === "object" && "props" in node ? text((node as ReactElement<Props>).props.children) : "";
}
const interactive = () => all(host!.tree, (el) => el.type === "button" || el.type === "input" || el.type === "select");
const inputUtc = (instant: string) => instant.slice(0, 16);

describe("MonitorControls", () => {
  it("offers the three range presets as radio buttons, checking the one that matches the window", () => {
    mount(day24);
    expect(PRESETS.map(([id]) => one(`monitor-range-${id}`).props["aria-checked"])).toEqual([true, false, false]);
    for (const [id] of PRESETS) expect(one(`monitor-range-${id}`).type).toBe("button");
    host!.unmount();
    mount({ ...day24, since: iso(Date.parse(MIDNIGHT) - 30 * DAY), until: MIDNIGHT, bucket: "day" });
    expect(PRESETS.map(([id]) => one(`monitor-range-${id}`).props["aria-checked"])).toEqual([false, false, true]);
    // A window of the same length that does not end at the present is not that preset.
    host!.unmount();
    mount({ ...day24, since: iso(Date.parse(UNTIL) - 8 * DAY), until: iso(Date.parse(UNTIL) - 7 * DAY) });
    expect(PRESETS.map(([id]) => one(`monitor-range-${id}`).props["aria-checked"])).toEqual([false, false, false]);
  });

  it("names From and To in the selected clock", () => {
    mount(day24);
    expect(text(host!.tree)).toContain("From (UTC)");
    expect(text(host!.tree)).toContain("To (UTC)");
    host!.unmount();
    mount({ ...day24, zone: "Asia/Kolkata" });
    expect(text(host!.tree)).toContain("From (your time)");
    expect(text(host!.tree)).toContain("To (your time)");
  });

  it("asks for each preset on its bucket boundary and keeps the grouping", () => {
    for (const [id, ms, bucket] of PRESETS) {
      mount({ ...day24, by: "model" });
      click(host!, `monitor-range-${id}`);
      const end = bucket === "day" ? MIDNIGHT : UNTIL;
      expect(onChange).toHaveBeenLastCalledWith({ since: iso(Date.parse(end) - ms), until: end, bucket, by: "model", zone: undefined });
      host!.unmount();
    }
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it("switches between hour and day with aria-checked showing the current bucket", () => {
    mount(day24);
    expect(one("monitor-bucket-hour").props["aria-checked"]).toBe(true);
    expect(one("monitor-bucket-day").props["aria-checked"]).toBe(false);
    click(host!, "monitor-bucket-day");
    expect(onChange).toHaveBeenLastCalledWith({ ...day24, bucket: "day" });
  });

  it("allows Hour on 30 days, but on a range over about 41 days says why instead of asking", () => {
    const thirty: MonitorQuery = { ...day24, since: iso(Date.parse(UNTIL) - 30 * DAY), bucket: "day" };
    mount(thirty);
    click(host!, "monitor-bucket-hour");
    expect(onChange).toHaveBeenLastCalledWith({ ...thirty, bucket: "hour" });
    host!.unmount(); onChange.mockReset();

    mount({ ...day24, since: iso(Date.parse(UNTIL) - 60 * DAY), bucket: "day" });
    expect(one("monitor-bucket-hour").props.disabled).not.toBe(true);
    click(host!, "monitor-bucket-hour");
    expect(onChange).not.toHaveBeenCalled();
    const message = text(one("monitor-controls-message").props.children);
    expect(message).toMatch(/1,000/);
    expect(message).toMatch(/Day|shorter/);
  });

  it("shows since and until as local date-times and sends a changed one as an ISO instant in UTC", () => {
    const localDay = { ...day24, zone: "Asia/Kolkata" };
    mount(localDay);
    const since = one("monitor-since"), until = one("monitor-until");
    expect(since.type).toBe("input");
    expect(since.props.type).toBe("datetime-local");
    expect(until.props.type).toBe("datetime-local");
    expect(since.props.value).toBe("2026-05-09T18:30");
    expect(until.props.value).toBe("2026-05-10T18:30");
    change(host!, "monitor-since", "2026-05-08T08:30");
    expect(onChange).toHaveBeenLastCalledWith({ ...localDay, since: "2026-05-08T03:00:00.000Z" });
    expect(onChange.mock.lastCall![0].since).toMatch(/Z$/);
    change(host!, "monitor-until", "2026-05-10T09:15");
    expect(onChange).toHaveBeenLastCalledWith({ ...localDay, until: "2026-05-10T03:45:00.000Z" });
  });

  it("refuses a since that is not before until, in words beside the inputs, without asking the server", () => {
    mount(day24);
    change(host!, "monitor-since", inputUtc(day24.until));
    expect(onChange).not.toHaveBeenCalled();
    expect(text(one("monitor-controls-message").props.children)).toMatch(/before/i);
    expect(one("monitor-since").props["aria-invalid"]).toBe(true);
    expect(one("monitor-since").props.value).toBe(inputUtc(day24.until));
    change(host!, "monitor-since", "2026-05-09T00:00");
    expect(onChange).toHaveBeenLastCalledWith({ ...day24, since: "2026-05-09T00:00:00.000Z" });
    expect(controls(host!.tree, "monitor-controls-message")).toHaveLength(0);
  });

  it("asks per day when a custom range is too long for hourly buckets", () => {
    mount(day24);
    change(host!, "monitor-since", "2026-01-01T00:00");
    expect(onChange).toHaveBeenLastCalledWith({ ...day24, since: "2026-01-01T00:00:00.000Z", bucket: "day" });
  });

  it("splits the charts by entry, model or status, or not at all, through one select that also groups the table", () => {
    expect(renderToStaticMarkup(<MonitorControls query={day24} onChange={onChange} now={() => new Date(NOW)} busy={false} />)).toContain("Split by");
    const onSplit = vi.fn<(on: boolean) => void>();
    host = new ActionHost(() => <MonitorControls query={day24} onChange={onChange} now={() => NOW} busy={false} split={false} onSplit={onSplit} />);
    const select = one("monitor-by");
    expect(select.type).toBe("select");
    expect(select.props.value).toBe("none");
    const options = all(select.props.children, (el) => el.type === "option");
    expect(options.map((option) => [option.props.value, text(option.props.children)])).toEqual(
      [["none", "None"], ["entry", "Entry"], ["model", "Model"], ["status", "Status"]]);
    change(host, "monitor-by", "status");
    expect(onChange).toHaveBeenLastCalledWith({ ...day24, by: "status" });
    expect(onSplit).toHaveBeenLastCalledWith(true);
    // Splitting by the grouping the table has asks the server nothing new.
    onChange.mockClear();
    change(host, "monitor-by", "entry");
    expect(onChange).not.toHaveBeenCalled();
    expect(onSplit).toHaveBeenLastCalledWith(true);
    change(host, "monitor-by", "none");
    expect(onSplit).toHaveBeenLastCalledWith(false);
    expect(onChange).not.toHaveBeenCalled();
    host.unmount();
    host = new ActionHost(() => <MonitorControls query={{ ...day24, by: "model" }} onChange={onChange} now={() => NOW} busy={false} split onSplit={onSplit} />);
    expect(one("monitor-by").props.value).toBe("model");
  });

  it("marks itself busy while a read is out but greys no control out", () => {
    mount(day24, { busy: true });
    expect(all(host!.tree, (el) => el.props["aria-busy"] === true).length).toBeGreaterThan(0);
    expect(interactive().length).toBeGreaterThanOrEqual(8);
    for (const control of interactive()) expect(control.props.disabled).not.toBe(true);
    click(host!, "monitor-range-7d");
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("gives every control a 44 px target when narrow and 32 px otherwise", () => {
    mount(day24, { narrow: true });
    click(host!, "monitor-controls-summary");
    for (const control of interactive()) expect(control.props.style?.minHeight).toBe(44);
    host!.unmount();
    mount(day24);
    for (const control of interactive()) expect(control.props.style?.minHeight).toBe(32);
  });

  it("offers 5-minute buckets beside Hour and Day, and says why when a range is too long for them", () => {
    mount(day24);
    expect(one("monitor-bucket-5m").props["aria-checked"]).toBe(false);
    click(host!, "monitor-bucket-5m");
    expect(onChange).toHaveBeenLastCalledWith({ ...day24, bucket: "5m" });
    host!.unmount();
    mount({ ...day24, since: iso(Date.parse(UNTIL) - 7 * DAY) });
    click(host!, "monitor-bucket-5m");
    expect(text(one("monitor-controls-message").props.children)).toMatch(/^5 minutes is not available for this range: it would need 2,016 buckets/);
  });

  it("says Custom when the window is not one of the presets", () => {
    mount({ ...day24, since: iso(Date.parse(UNTIL) - 2 * DAY) });
    expect(text(one("monitor-range-custom").props.children)).toBe("Custom");
    host!.unmount();
    mount(day24);
    expect(controls(host!.tree, "monitor-range-custom")).toHaveLength(0);
  });
});
