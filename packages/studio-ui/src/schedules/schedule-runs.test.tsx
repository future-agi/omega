// @vitest-environment jsdom
// A run and its schedule link both ways. On the run, "Schedule: <entry>" opens the Schedules dialog at that schedule; in the
// dialog, each schedule's Recent runs lists the runs it started (GET /studio/v1/runs?cron=<id>), read only when asked, each
// with its time in house style and "Run now" for a manual run. The Last firing says that Run now is not a scheduled firing.
// Deterministic component interactions in jsdom; not browser or live-server evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { StudioCronView } from "@omega/studio-protocol";
import type { StudioInfo, StudioRunListItem, StudioRunStarter } from "@omega/studio-protocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { StartedByLine } from "../run/StartedBy.js";
import { SchedulesPanel } from "./SchedulesPanel.js";

vi.mock("../app/useModalFocus.js", async (original) => ({ ...(await original<typeof import("../app/useModalFocus.js")>()), useModalFocus: () => undefined }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const cron = (id: string, entry: string): StudioCronView => ({
  id, schedule: "0 6 * * *", timezone: "UTC", entry, threadId: null, paused: false,
  nextRunAt: "2026-11-13T06:00:00.000Z", lastRunAt: null, lastRunId: null, lastSkippedAt: null, createdAt: "2026-11-12T09:00:00.000Z",
  createdBy: "sha256:0123456789ab"
});
const schedule = { id: "cron_2", entry: "summarizer", cron: "0 6 * * *", timezone: "UTC" };
const item = (id: string, createdAt: string, startedBy: StudioRunStarter): StudioRunListItem => ({
  id, workflowId: "summarizer", traceId: "", status: "succeeded", createdAt, updatedAt: createdAt, lastCheckpointId: null, threadId: null,
  entryId: "summarizer", project: null, startedBy
});
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

let root: Root | undefined;
let host: HTMLElement | undefined;
let reads: string[] = [];
beforeEach(() => {
  reads = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if ((init?.method ?? "GET").toUpperCase() !== "GET") throw new Error("Unexpected write");
    reads.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/studio/v1/crons") return json({ crons: [cron("cron_1", "greeter"), cron("cron_2", "summarizer")], limit: 50 });
    if (url.pathname === "/studio/v1/runs" && url.searchParams.get("cron") === "cron_2") {
      return json({ runs: [
        item("run_now", "2026-11-12T10:30:00.000Z", { kind: "schedule", schedule: { ...schedule, runNow: true } }),
        item("run_fired", "2026-11-12T06:00:01.000Z", { kind: "schedule", schedule: { ...schedule, scheduledAt: "2026-11-12T06:00:00.000Z" } })
      ], total: 2, nextOffset: null });
    }
    throw new Error(`Unexpected read ${url.pathname}${url.search}`);
  }));
});
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>{node}</ConnectionProvider>));
  return host;
}

describe("a run and its schedule, both ways", () => {
  it("opens the Schedules dialog at the run's schedule from Schedule: <entry> on the run", async () => {
    const opened = vi.fn();
    window.addEventListener("studio:open-schedules", opened);
    const page = await render(<StartedByLine runId="run_fired" starter={{ kind: "schedule", schedule }} className="turn-started-by" testId="turn-started-by" />);
    const link = page.querySelector<HTMLButtonElement>('[data-testid="started-by-schedule"]');
    expect(link?.tagName).toBe("BUTTON");
    expect(link?.textContent).toBe("Schedule: summarizer");
    await act(async () => { link!.click(); });
    expect(opened).toHaveBeenCalledTimes(1);
    window.removeEventListener("studio:open-schedules", opened);
    act(() => root?.unmount()); host?.remove();

    const panel = await render(<SchedulesPanel close={() => undefined} />);
    await vi.waitFor(() => expect(panel.querySelector('[data-cron-id="cron_2"]')).not.toBeNull());
    expect(panel.querySelector('[data-cron-id="cron_2"]')?.getAttribute("data-focused")).toBe("true");
    expect(panel.querySelector('[data-cron-id="cron_1"]')?.getAttribute("data-focused")).toBeNull();
    expect(reads).toEqual(["/studio/v1/crons"]);
  });

  it("lists a schedule's recent runs only when asked, Run now marked as such, with house-style times", async () => {
    const panel = await render(<SchedulesPanel close={() => undefined} />);
    await vi.waitFor(() => expect(panel.querySelector('[data-cron-id="cron_2"]')).not.toBeNull());
    expect(reads).toEqual(["/studio/v1/crons"]);
    const row = panel.querySelector('[data-cron-id="cron_2"]')!;
    expect(row.textContent).toContain("Run now does not count as a scheduled firing.");
    const recent = row.querySelector<HTMLButtonElement>('[data-testid="schedule-recent-runs"]')!;
    expect(recent.textContent).toBe("Recent runs");
    await act(async () => { recent.click(); });
    await vi.waitFor(() => expect(row.querySelectorAll('[data-testid="schedule-run"]')).toHaveLength(2));
    expect(reads).toEqual(["/studio/v1/crons", "/studio/v1/runs?cron=cron_2&limit=5"]);
    const runs = [...row.querySelectorAll('[data-testid="schedule-run"]')];
    expect(runs[0]!.textContent).toContain("Run now");
    expect(runs[1]!.textContent).not.toContain("Run now");
    expect(runs[0]!.querySelector("time")?.getAttribute("datetime")).toBe("2026-11-12T10:30:00.000Z");
    expect(row.textContent).not.toContain("2026-11-12T10:30:00.000Z");
    expect(row.textContent).not.toContain("run_now");
    expect(runs[0]!.querySelector("a")?.getAttribute("href")).toContain("run_now");
  });
});
