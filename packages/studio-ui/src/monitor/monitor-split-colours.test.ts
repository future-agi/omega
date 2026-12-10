import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { beforeEach, expect, it } from "vitest";
import { chosenGroupColour, drillInto, monitorCharts, resetGroupColours, splitGroups } from "./monitor-model.js";

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;

beforeEach(() => { resetGroupColours(); });

it("keeps each group's palette slot when the order or the groups drawn change", () => {
  const first = fixture.buckets[0]!;
  const data: StudioRunAnalytics = { ...fixture, buckets: [{ ...first, groups: [
    { ...first.groups[0]!, key: "alpha", runs: 5, errors: 1 },
    { ...first.groups[0]!, key: "beta", runs: 6, errors: 3 },
    { ...first.groups[0]!, key: "gamma", runs: 7, errors: 0 }
  ] }] };
  const runs = splitGroups(data, "entry", "runs", 2).groups;
  const errors = splitGroups(data, "entry", "errors", 2).groups;
  const chosen = splitGroups(data, "entry", [runs[0]!, errors[0]!], 2).groups;
  expect(runs.map((group) => group.key)).toEqual(["gamma", "beta"]);
  expect(errors.map((group) => group.key)).toEqual(["beta", "alpha"]);
  expect(chosen.find((group) => group.key === "beta")?.colour).toBe(errors[0]!.colour);
  expect(runs[1]!.colour).toBe(errors[0]!.colour);
  expect(new Set([runs[0]!.colour, runs[1]!.colour, errors[1]!.colour]).size).toBe(3);
});

it("keeps a key's palette slot across windows, presets, grouping and a drill", () => {
  const first = fixture.buckets[0]!;
  const slice = first.groups[0]!;
  const summarize = { ...slice, key: "summarize", runs: 17, finished: 17, errors: 2 };
  const short: StudioRunAnalytics = { ...fixture, window: { ...fixture.window, until: first.end }, buckets: [{ ...first, groups: [summarize] }] };
  const long: StudioRunAnalytics = { ...fixture, buckets: [{ ...first, groups: [summarize,
    { ...slice, key: "refunds", runs: 20, finished: 20, errors: 0 }
  ] }, fixture.buckets[1]!] };
  const slot = splitGroups(short, "entry", "runs").groups[0]!.colour;
  const byRuns = splitGroups(long, "entry", "runs");
  expect(byRuns.groups.find(({ key }) => key === "summarize")?.colour).toBe(slot);
  expect(splitGroups(long, "entry", "errors").groups[0]?.colour).toBe(slot);
  expect(splitGroups(long, "model", "runs").groups.find(({ key }) => key === "summarize")?.colour).toBe(slot);
  expect(splitGroups(drillInto(long, "summarize").data, "entry").groups[0]?.colour).toBe(slot);
  expect(chosenGroupColour("summarize", [], new Map())).toBe(slot);
  expect(chosenGroupColour("summarize", [], byRuns.colours)).toBe(slot);

  for (const keys of [["summarize"], ["refunds", "summarize"]]) {
    const runs = monitorCharts(long, undefined, { by: "entry", keys })[0]!;
    expect(runs.series.find(({ id }) => id === "runs:summarize")?.colour).toBe(slot);
  }
});

it("resolves colliding keys deterministically and keeps existing chosen strokes", () => {
  const bucket = fixture.buckets[0]!;
  const groups = ["alpha", "archival"].map((key) => ({ ...bucket.groups[0]!, key }));
  const data = { ...fixture, buckets: [{ ...bucket, groups }] };
  const forwards = splitGroups(data, "entry", "runs");
  const backwards = splitGroups({ ...data, buckets: [{ ...bucket, groups: [...groups].reverse() }] }, "entry", "errors");
  expect(forwards.colours).toEqual(backwards.colours);
  const [first, second] = forwards.groups;
  expect(first?.colour).not.toBe(second?.colour);
  const chosen = chosenGroupColour(second!.key, [first!], new Map());
  expect(chosen).toBe(second?.colour);
  expect(splitGroups(data, "entry", [first!, { key: second!.key, colour: chosen }]).groups).toEqual(forwards.groups);
});

it("keeps a colliding key's stroke when the key it collided with leaves or joins the window", () => {
  const bucket = fixture.buckets[0]!;
  const window = (...keys: string[]): StudioRunAnalytics => ({ ...fixture, buckets: [{ ...bucket, groups: keys.map((key) => ({ ...bucket.groups[0]!, key })) }] });
  const colour = (data: StudioRunAnalytics, key: string) => splitGroups(data, "entry", "runs").groups.find((group) => group.key === key)?.colour;
  const together = colour(window("alpha", "archival"), "archival");
  expect(colour(window("archival"), "archival")).toBe(together);
  expect(colour(window("alpha", "archival"), "archival")).toBe(together);
  expect(chosenGroupColour("archival", [], new Map())).toBe(together);

  resetGroupColours();
  const alone = colour(window("archival"), "archival");
  const both = splitGroups(window("alpha", "archival"), "entry", "runs").groups;
  expect(both.find((group) => group.key === "archival")?.colour).toBe(alone);
  expect(new Set(both.map((group) => group.colour)).size).toBe(2);
});
