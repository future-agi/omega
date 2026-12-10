// @vitest-environment jsdom
// The Schedules panel for a caller whose list (info.caller.may) refuses changing or deleting schedules: each schedule's Pause or Resume,
// Run now, Edit and Delete are off up front, each with its one reason "Your role can't …" on its own line under it (the one refused-control
// pattern: disabled, data-refused, the reason as a title and as words), so a viewer is never offered a click the server then refuses. Run
// now also follows the run the schedule would start. For an editor they are live, and so are Save changes and Delete schedule behind them.
// A 403 that still comes back is said in the same voice. Deterministic component interactions in jsdom; not browser or live-server evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { StudioCronView } from "@omega/studio-protocol";
import type { StudioCaller, StudioCallerAbility, StudioInfo } from "@omega/studio-protocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { SchedulesPanel } from "./SchedulesPanel.js";

vi.mock("../app/useModalFocus.js", async (original) => ({ ...(await original<typeof import("../app/useModalFocus.js")>()), useModalFocus: () => undefined }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const cron: StudioCronView = {
  id: "cron_1", schedule: "*/5 * * * *", timezone: "Europe/Berlin", entry: "support", threadId: null, paused: false,
  nextRunAt: "2026-11-12T10:05:00.000Z", lastRunAt: null, lastRunId: null, lastSkippedAt: null, createdAt: "2026-11-12T09:00:00.000Z",
  createdBy: "sha256:0123456789ab"
};
const VIEWERS = "Viewers can look but not change anything.";
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const ROW = ["schedule-pause", "schedule-run-now", "schedule-edit", "schedule-delete"] as const;

let root: Root | undefined;
let host: HTMLElement | undefined;
let writes: Array<readonly [string, string]> = [];
let refuseWrites = false;
let listed: StudioCronView = cron;
let bodies: unknown[] = [];
beforeEach(() => {
  writes = []; refuseWrites = false; listed = cron; bodies = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "GET" && url.pathname === "/studio/v1/crons") return json({ crons: [listed], limit: 50 });
    writes.push([method, url.pathname]);
    bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
    return refuseWrites ? json({ error: { code: "forbidden", message: VIEWERS } }, 403) : json({ ...cron, paused: true });
  }));
});
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

let shownInfo: StudioInfo | undefined;
async function open(may: readonly StudioCallerAbility[]): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  shownInfo = info({ name: "Vera Viewer", kind: "user", may: [...may] });
  vi.spyOn(connection.api, "info").mockResolvedValue(shownInfo);
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}><SchedulesPanel close={() => undefined} /></ConnectionProvider>));
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="schedule-edit"]')).not.toBeNull());
  return host;
}
const button = (page: HTMLElement, testId: string) => page.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
/** The control is off in the one refused pattern, its reason the next element, a line of its own, wrapped with it and nothing else. */
function expectRefused(page: HTMLElement, testId: string, reason: string) {
  const control = button(page, testId);
  expect(control, testId).not.toBeNull();
  expect(control.disabled, testId).toBe(true);
  expect(control.getAttribute("data-refused"), testId).toBe("true");
  expect(control.title, testId).toBe(reason);
  const note = control.nextElementSibling as HTMLElement | null;
  expect(note?.classList.contains("refused-note"), testId).toBe(true);
  expect(note?.classList.contains("refused-line"), testId).toBe(true);
  expect(note?.textContent, testId).toBe(reason);
  expect(control.parentElement?.classList.contains("refused-control"), testId).toBe(true);
  // No leftover text (a " " of the old beside style) between the control and its line.
  expect([...control.parentElement!.childNodes], testId).toEqual([control, note]);
}

describe("a schedule's own controls follow the caller's list", () => {
  it("a viewer finds Pause, Run now, Edit and Delete off, each with its reason on its own line under it, and New schedule the same way", async () => {
    const page = await open([]);
    expectRefused(page, "schedule-pause", CALLER_REFUSED_REASON["crons:update"]);
    expectRefused(page, "schedule-run-now", CALLER_REFUSED_REASON["crons:update"]);
    expectRefused(page, "schedule-edit", CALLER_REFUSED_REASON["crons:update"]);
    expectRefused(page, "schedule-delete", CALLER_REFUSED_REASON["crons:delete"]);
    expectRefused(page, "schedule-new", CALLER_REFUSED_REASON["crons:create"]);
    for (const testId of ROW) await act(async () => { button(page, testId).click(); });
    expect(writes).toEqual([]);
  });

  it("an editor's row controls are live with no reason, and so are Save changes and Delete schedule behind Edit and Delete", async () => {
    const page = await open(["crons:create", "crons:update", "crons:delete", "runs:create"]);
    for (const testId of ROW) expect(button(page, testId).disabled, testId).toBe(false);
    expect(page.textContent).not.toContain("Your role can't");
    await act(async () => { button(page, "schedule-edit").click(); });
    expect(button(page, "schedule-save").disabled).toBe(false);
    await act(async () => { [...page.querySelectorAll("button")].find((each) => each.textContent === "Cancel")!.click(); });
    await act(async () => { button(page, "schedule-delete").click(); });
    expect(button(page, "schedule-delete-confirm").disabled).toBe(false);
  });

  it("Run now also follows the run the schedule would start: a caller who may change schedules but not start background runs finds only it off", async () => {
    const page = await open(["crons:update", "crons:delete"]);
    for (const testId of ["schedule-pause", "schedule-edit", "schedule-delete"]) expect(button(page, testId).disabled, testId).toBe(false);
    expectRefused(page, "schedule-run-now", "Your role can't start this schedule's run");
  });

  it("a 403 that still comes back on Pause or Delete reads in the role's voice, with the server's reason after it", async () => {
    refuseWrites = true;
    const page = await open(["crons:update", "crons:delete", "runs:create"]);
    await act(async () => { button(page, "schedule-pause").click(); });
    await vi.waitFor(() => expect(page.textContent).toContain(`${CALLER_REFUSED_REASON["crons:update"]}. ${VIEWERS}`));
    await act(async () => { button(page, "schedule-delete").click(); });
    await act(async () => { button(page, "schedule-delete-confirm").click(); });
    await vi.waitFor(() => expect(page.textContent).toContain(`${CALLER_REFUSED_REASON["crons:delete"]}. ${VIEWERS}`));
    expect(writes).toEqual([["PATCH", "/studio/v1/crons/cron_1"], ["DELETE", "/studio/v1/crons/cron_1"]]);
  });

  it("Save changes of a new input also follows the run the schedule would start; an edit of the schedule alone needs only the update", async () => {
    const page = await open(["crons:update", "crons:delete"]);
    await act(async () => { button(page, "schedule-edit").click(); });
    expect(button(page, "schedule-save").disabled).toBe(false);
    await typeInput(page, '{"question":"status"}');
    expectRefused(page, "schedule-save", "Your role can't start this schedule's run");
    await act(async () => { button(page, "schedule-save").click(); });
    await typeInput(page, "  ");
    expect(button(page, "schedule-save").disabled).toBe(false);
    expect(writes).toEqual([]);
  });

  it("Save changes of a new input for a schedule that deletes its new conversation also needs deleting conversations", async () => {
    listed = { ...cron, newThread: true, onRunCompleted: "delete" };
    const page = await open(["crons:update", "runs:create", "threads:create", "run"]);
    await act(async () => { button(page, "schedule-edit").click(); });
    await typeInput(page, "{}");
    expectRefused(page, "schedule-save", "Your role can't start this schedule's run");
    await typeInput(page, "");
    expect(button(page, "schedule-save").disabled).toBe(false);
  });

  it("a 403 on Save of a new input whose run the role is refused at the attempt reads as the run's refusal", async () => {
    refuseWrites = true;
    const page = await open(["crons:update", "runs:create"]);
    await act(async () => { button(page, "schedule-edit").click(); });
    await typeInput(page, "{}");
    expect(button(page, "schedule-save").disabled).toBe(false);
    // The role changed after the list was read: the page holds the new list at the attempt, the button was drawn from the old one.
    (shownInfo!.caller!.may as StudioCallerAbility[]).splice(1, 1);
    await act(async () => { button(page, "schedule-save").click(); });
    await vi.waitFor(() => expect(page.textContent).toContain("Your role can't start this schedule's run"));
    expect(page.textContent).not.toContain(CALLER_REFUSED_REASON["crons:update"]);
    expect(writes).toEqual([["PATCH", "/studio/v1/crons/cron_1"]]);
    expect(bodies).toEqual([{ input: {} }]);
  });
});

async function typeInput(page: HTMLElement, value: string): Promise<void> {
  const area = page.querySelector<HTMLTextAreaElement>('textarea[name="input"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => { setter.call(area, value); area.dispatchEvent(new Event("input", { bubbles: true })); });
}
