// @vitest-environment jsdom
// The Schedules dialog says firing times in house-style words (When), with the exact ISO value on the <time dateTime>, and shows a
// schedule's conversation and last run as named links rather than raw ids; each id stays on its link's title.
// Deterministic component rendering in jsdom; not browser or live-server evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { StudioCronView } from "@omega/studio-protocol";
import type { StudioInfo } from "@omega/studio-protocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { SchedulesPanel } from "./SchedulesPanel.js";

vi.mock("../app/useModalFocus.js", async (original) => ({ ...(await original<typeof import("../app/useModalFocus.js")>()), useModalFocus: () => undefined }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const NEXT = "2026-11-28T14:00:00.000Z", LAST = "2026-11-27T14:00:00.000Z", SKIPPED = "2025-03-02T09:30:00.000Z";
const onThread: StudioCronView = {
  id: "cron_thread", schedule: "0 14 * * *", timezone: "UTC", entry: "summarizer", threadId: "thread_abc123", paused: false,
  nextRunAt: NEXT, lastRunAt: LAST, lastRunId: "workflow_run_feedbeef01", lastSkippedAt: SKIPPED, createdAt: "2026-11-12T09:00:00.000Z",
  createdBy: "sha256:0123456789ab"
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/studio/v1/crons") return json({ crons: [onThread], limit: 50 });
    throw new Error(`Unexpected read ${url.pathname}${url.search}`);
  }));
});
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function render(): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><SchedulesPanel close={() => undefined} /></ConnectionProvider>));
  await vi.waitFor(() => expect(host!.querySelector('[data-cron-id="cron_thread"]')).not.toBeNull());
  return host;
}
const detail = (row: Element, term: string): HTMLElement => {
  const dt = [...row.querySelectorAll("dt")].find((item) => item.textContent === term);
  expect(dt, `a ${term} term`).toBeDefined();
  return dt!.nextElementSibling as HTMLElement;
};

describe("Schedules dialog times and ids", () => {
  it("says each firing time in words, the exact ISO value on its <time dateTime>", async () => {
    const row = (await render()).querySelector('[data-cron-id="cron_thread"]')!;
    for (const [term, at] of [["Next firing", NEXT], ["Last firing", LAST], ["Last skipped time", SKIPPED]] as const) {
      const time = detail(row, term).querySelector("time");
      expect(time, `${term} as a <time>`).not.toBeNull();
      expect(time!.getAttribute("datetime")).toBe(at);
      expect(time!.getAttribute("title")).toBeTruthy();
      expect(time!.textContent).not.toBe("");
    }
    expect(row.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(detail(row, "Last skipped time").querySelector("time")!.textContent).toContain("2025");
  });

  it("names the conversation and the last run as links, each id on the link's title only", async () => {
    const page = await render();
    const row = page.querySelector('[data-cron-id="cron_thread"]')!;
    const thread = detail(row, "Chat").querySelector("a");
    expect(thread?.textContent).toBe("Open chat");
    expect(thread?.getAttribute("title")).toBe("thread_abc123");
    expect(thread?.getAttribute("href")).toBe("#/t/thread_abc123");
    const run = detail(row, "Last run").querySelector("a");
    expect(run?.textContent).toBe("Open last run");
    expect(run?.getAttribute("title")).toBe("workflow_run_feedbeef01");
    expect(run?.getAttribute("href")).toBe("#/t/thread_abc123?run=workflow_run_feedbeef01");
    expect(row.textContent).not.toContain("thread_abc123");
    expect(row.textContent).not.toContain("workflow_run_feedbeef01");
    // Opening the dialog focuses Close; the links join the tab order where they sit, each with its own name.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
  });
});
