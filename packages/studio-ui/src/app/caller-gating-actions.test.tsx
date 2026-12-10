// @vitest-environment jsdom
// Rename (a conversation), New assistant, New schedule and Run several are off, with one line why, for a caller whose list (info.caller.may)
// refuses the ability each one's route needs, and on for a caller it allows, as the other gated actions are. Deterministic component
// interactions; not browser evidence.
import type { StudioCaller, StudioCallerAbility, StudioInfo, StudioThread } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Composer as RunComposer } from "../input/Composer.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { PresetSheet } from "../presets/PresetSheet.js";
import { SchedulesPanel } from "../schedules/SchedulesPanel.js";
import { ThreadRow } from "../threads/ThreadRow.js";
import { railThreads } from "../threads/shown-thread.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "presets", "prices", "crons"] as never,
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
const thread: StudioThread = {
  id: "thread_1", name: "Refund for order A-1001", entryId: "support", metadata: {}, status: "idle", runs: [], runCount: 1,
  lastRunId: "run_1", lastRunStatus: "succeeded", createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z"
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
async function server(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && url.pathname === "/studio/v1/crons") return json({ crons: [], limit: 50 });
  if (method === "GET" && url.pathname === "/studio/v1/entries/support/presets") {
    return json({ protocol: "studio-presets/1", entryId: "support", presets: [], defaultPresetId: null, options: { agents: [], contextSchema: null, nodes: [], problems: [] } });
  }
  return json({ error: { code: "not_found", message: "Not in this fixture" } }, 404);
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { vi.stubGlobal("fetch", vi.fn(server)); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const noop = () => undefined;

async function show(caller: StudioCaller): Promise<HTMLElement> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <ul><ThreadRow shown={railThreads([thread], new Set(), "")[0]!} current={false} currentRunId={undefined} showEntry={false} openThread={noop} openRun={noop}
      rename={noop} askDelete={noop} copy={noop} saveMetadata={async () => undefined} /></ul>
    <RunComposer entryId="support" agent="Support" schema={null} lastInput={undefined} phase={{ kind: "idle" }} onSend={noop} onCancel={noop} onContinue={noop}
      busy={false} problem={undefined} onRunMany={noop} />
    <PresetSheet entryId="support" close={noop} />
    <SchedulesPanel close={noop} />
  </ConnectionProvider>));
  await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="thread-menu"]')!.click(); });
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="preset-new"]')).not.toBeNull());
  await vi.waitFor(() => expect(host!.querySelector('[data-testid="schedule-new"]')).not.toBeNull());
  return host;
}
const off = (control: HTMLElement) => (control as HTMLButtonElement).disabled === true || control.getAttribute("aria-disabled") === "true";

const ACTIONS: ReadonlyArray<{ readonly testId: string; readonly ability: StudioCallerAbility; readonly reason: string }> = [
  { testId: "thread-rename", ability: "threads:update", reason: "Your role can't rename conversations or edit their metadata" },
  { testId: "preset-new", ability: "assistants:create", reason: "Your role can't create agents" },
  { testId: "schedule-new", ability: "crons:create", reason: "Your role can't make schedules" },
  { testId: "run-many-open", ability: "runs:create", reason: "Your role can't run several inputs" }
];

describe("Rename, New assistant, New schedule and Run several are not offered to a caller whose list refuses them", () => {
  it("a viewer finds each off, with its one line in its title and on the page", async () => {
    const page = await show({ name: "Vera Viewer", kind: "user", may: [] });
    for (const { testId, reason } of ACTIONS) {
      const control = page.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      expect(control, testId).not.toBeNull();
      expect(off(control!), testId).toBe(true);
      expect(control!.getAttribute("title"), testId).toBe(reason);
      expect(page.textContent, testId).toContain(reason);
    }
  });
  it("a viewer's double-click on a conversation's name opens no rename field", async () => {
    const page = await show({ name: "Vera Viewer", kind: "user", may: [] });
    const name = page.querySelector<HTMLButtonElement>('[data-testid="thread-open"]')!;
    await act(async () => { name.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(page.querySelector('[data-testid="thread-rename-field"]')).toBeNull();
  });
  it("a caller whose list allows each finds them on", async () => {
    const page = await show({ name: "Ada", kind: "user", may: ACTIONS.map((action) => action.ability) });
    for (const { testId } of ACTIONS) expect(off(page.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!), testId).toBe(false);
  });
  it("a server that names no list refuses none of them up front", async () => {
    const page = await show({ name: "Ada", kind: "user" });
    for (const { testId } of ACTIONS) expect(off(page.querySelector<HTMLElement>(`[data-testid="${testId}"]`)!), testId).toBe(false);
  });
});
