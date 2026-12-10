import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import type { StudioRunListItem, StudioRunListPage, StudioRunListQuery } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { MonitorSheet } from "../monitor/MonitorSheet.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { RunsSheet } from "./RunsSheet.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));
vi.mock("../receipts/AuditDrawer.js", () => ({ AuditDrawer: () => null }));
vi.mock("../monitor/useRunAnalytics.js", () => ({ useRunAnalytics: () => ({ load: { kind: "ready", data: report,
  query: { ...report.window, since: "2026-05-03T00:00:00.000Z", until: "2026-05-05T00:00:00.000Z" } }, retry: vi.fn() }) }));

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;
const report: StudioRunAnalytics = { ...fixture, window: { ...fixture.window, by: "model" } };
const listRuns = vi.fn<(query: StudioRunListQuery) => Promise<StudioRunListPage>>();
const connection = { call: <T,>(use: (api: { listRuns: typeof listRuns }) => Promise<T>) => use({ listRuns }) };
const run = (id: string, createdAt: string, entryId = "triage"): StudioRunListItem => ({
  id, entryId, status: "failed", workflowId: "workflow", traceId: id, threadId: null, lastCheckpointId: null, project: null,
  createdAt, updatedAt: "2026-11-26T00:00:00.000Z"
});
const markup = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
const ids = (host: ActionHost) => controls(host.tree, "runs-row").map(({ props }) => (props as { "data-run-id"?: string })["data-run-id"]);

beforeEach(() => listRuns.mockReset());

it("uses the Monitor's clock for the range and run start across a clock change", async () => {
  const drill = { by: "model", key: "vendor:model", errorsOnly: false, since: "2026-11-01T04:00:00.000Z",
    until: "2026-11-02T05:00:00.000Z", zone: "America/New_York" } as const;
  const createdAt = "2026-11-02T04:30:00.000Z";
  const entry = "customer-support-escalation-with-refund-policy-lookup";
  listRuns.mockResolvedValue({ runs: [run("in-window", createdAt, entry)], total: 1, nextOffset: null });
  const host = new ActionHost(() => <RunsSheet close={vi.fn()} readOnly drill={drill} />);
  await host.settle();
  expect(markup(host)).toContain("Nov 1, 00:00 GMT-4 – Nov 2, 00:00 GMT-5 America/New_York");
  expect(markup(host)).toContain(`Started <time dateTime="${createdAt}" title="${createdAt}">Nov 1, 23:30 GMT-5</time>`);
  expect(markup(host)).toContain(`title="${entry}">${entry}</span>`);
  expect(markup(host)).not.toContain("cannot narrow");
  expect(markup(host)).toContain("Model: vendor:model");
  expect(controls(host.tree, "runs-close")[0]?.props.children).toBe("Back to Monitor");
  expect(ids(host)).toEqual(["in-window"]);
  host.unmount();
});

it("opens model-filtered runs from the table and the focused group with the visible report window", async () => {
  await import("./RunsSheet.js");
  listRuns.mockResolvedValue({ runs: [run("visible-window", "2026-05-02T00:00:00.000Z")], total: 1, nextOffset: null });
  const host = new ActionHost(() => <MonitorSheet close={vi.fn()} />);
  await host.settle();
  click(host, "monitor-row-runs");
  await host.settle();
  expect(ids(host)).toEqual(["visible-window"]);
  const query = { since: report.window.since, until: report.window.until, model: "review", limit: 50, offset: 0 };
  expect(listRuns).toHaveBeenLastCalledWith(query);
  click(host, "runs-close");
  click(host, "monitor-row-pick");
  click(host, "monitor-focus-runs");
  await host.settle();
  expect(ids(host)).toEqual(["visible-window"]);
  expect(markup(host)).not.toContain("cannot narrow");
  expect(listRuns).toHaveBeenLastCalledWith(query);
  host.unmount();
});
