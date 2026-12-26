// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4190/#/e/example?run=run-a&cmp=run-a%2Ca1%2Crun-b%2Cb1"}
// Browser connectivity and comparison retention through the app shell.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../app/App.js";
import { checkpointCompareDrawer } from "../compare/CheckpointCompare.js";
import { ConnectionProvider } from "./ConnectionProvider.js";
import { StudioConnection } from "./connection.js";

vi.mock("../app/EntryScreen.js", () => ({ EntryScreen: () => <checkpointCompareDrawer.Drawer
  close={() => undefined} entryId="example" runId="run-a" threadId={undefined} run={undefined} focus={undefined} /> }));
vi.mock("../theme/theme.js", () => ({ useTheme: () => ({ choice: "system", resolved: "light", cycle: () => undefined }) }));

const host = document.createElement("div");
const connection = () => new StudioConnection(window.location.origin, "x".repeat(43));
const select = () => host.querySelector<HTMLSelectElement>('[data-testid="compare-right-run"]')!;
const comparison = () => host.querySelector<HTMLElement>('section[aria-label="Comparison"]')!;
let root: Root;
let server: "ready" | "stopped" | "rejected";
let edition: number;
let online: boolean;
let answersOffline: boolean;

function info() {
  return { protocol: "studio-protocol/1.0", supported: ["1.0"], project: { name: "Example" } };
}

beforeEach(() => {
  server = "ready";
  edition = 1;
  online = true;
  answersOffline = false;
  vi.spyOn(window.navigator, "onLine", "get").mockImplementation(() => online);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if ((!online && !answersOffline) || server === "stopped") throw new TypeError("Failed to fetch");
    if (server === "rejected") return Response.json({ error: { code: "unauthorized", message: "Key rejected" } }, { status: 401 });
    const url = new URL(String(input));
    if (url.pathname.endsWith("/info")) return Response.json(info());
    if (url.pathname.endsWith("/runs")) return Response.json({ runs: [{ id: "run-a" }, { id: "run-b" }, { id: `run-${edition}` }] });
    const runId = url.pathname.includes("run-a") ? "run-a" : "run-b";
    const checkpoint = { id: runId === "run-a" ? "a1" : "b1", superstep: 0, createdAt: "2026-11-16T00:00:00Z",
      state: { count: `${runId}-${edition}`, payload: "x".repeat(2100) }, completedNodeIds: [], matchedEdgeIds: [] };
    if (url.pathname.endsWith("/checkpoints")) return Response.json({ items: [{ checkpoint }] });
    return Response.json({ runId, checkpoint });
  }));
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(studio: StudioConnection) {
  await act(async () => root.render(<ConnectionProvider connection={studio}><App /></ConnectionProvider>));
  expect(comparison().textContent).toContain("run-a-1");
}

async function setOnline(next: boolean) {
  online = next;
  await act(async () => { window.dispatchEvent(new Event(next ? "online" : "offline")); });
}

it("keeps the comparison and its focused picker through a browser connection loss", async () => {
  const studio = connection();
  await mount(studio);
  const right = select();
  right.focus();
  const view = right.closest(".view");
  const epoch = studio.epoch;

  await setOnline(false);
  expect(host.textContent).toContain("Connection lost. Reconnecting…");
  expect(host.textContent).not.toContain("omega dev stopped");
  expect(view?.hasAttribute("hidden")).toBe(false);
  expect(comparison().textContent).toContain("Stale");
  expect(comparison().textContent).toContain("run-a-1");
  expect(document.activeElement).toBe(right);

  edition = 2;
  await setOnline(true);
  expect(studio.epoch).toBe(epoch + 1);
  expect(host.textContent).not.toContain("Connection lost. Reconnecting…");
  expect(comparison().textContent).not.toContain("Stale");
  expect(comparison().textContent).toContain("run-a-2");
  expect(Array.from(right.options, (option) => option.value)).toContain("run-2");
  expect(document.activeElement).toBe(right);
});

it("comes back by itself when omega dev answers again while the browser still has no network", async () => {
  const studio = connection();
  await mount(studio);
  const epoch = studio.epoch;
  vi.useFakeTimers();
  try {
    await setOnline(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(host.textContent).toContain("Connection lost. Reconnecting…");

    // omega dev is started again on this computer: no `online` event, and nothing pressed.
    edition = 2;
    answersOffline = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(host.textContent).not.toContain("Connection lost. Reconnecting…");
    expect(studio.epoch).toBe(epoch + 1);
    expect(comparison().textContent).toContain("run-a-2");
  } finally { vi.useRealTimers(); }
});

it("keeps focus in the drawer when refreshing a folded comparison value removes its button", async () => {
  await mount(connection());
  const drawer = select().closest('[role="dialog"]')!;
  const fold = drawer.querySelector<HTMLButtonElement>('[data-testid="compare-value-toggle"]')!;
  fold.focus();
  await setOnline(false);
  expect(document.activeElement).toBe(fold);
  await setOnline(true);
  expect(drawer.contains(document.activeElement)).toBe(true);
});

it.each(["stopped", "rejected"] as const)("shows the %s server gate when browser service returns", async (state) => {
  const studio = connection();
  await mount(studio);
  await setOnline(false);
  expect(host.textContent).toContain("Connection lost. Reconnecting…");
  server = state;
  await setOnline(true);
  // The rejected gate is set once the key facts have loaded (key-facts-load.ts: the card is whole when its gate is set), a
  // moment after the page is back online, so the gate is awaited rather than read in the same tick.
  await vi.waitFor(() => expect(host.textContent).not.toContain("Connection lost. Reconnecting…"));
  expect(select().closest(".view")?.hasAttribute("hidden")).toBe(true);
  if (state === "stopped") {
    expect(host.textContent).toContain("Not following changes");
    expect(host.textContent).toContain("omega dev stopped. Restart it; this page reconnects by itself.");
  } else {
    expect(host.querySelector('[data-testid="gate"][data-gate="rejected"] [data-testid="gate-key"]')).not.toBeNull();
  }
});
