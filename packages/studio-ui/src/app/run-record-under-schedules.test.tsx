// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openStudioDrawer } from "../interrupts/drawer-events.js";
import { AuditDrawer } from "../receipts/AuditDrawer.js";
import { DrawerChunkShell } from "./chunk-frame.js";
import { EntryView } from "./EntryView.js";
import { lazyChunk } from "./lazy-chunk.js";
import type { DrawerProps, DrawerRegistration } from "./registry.js";
import { useModalFocus } from "./useModalFocus.js";

const drawers = vi.hoisted((): DrawerRegistration[] => []);
vi.mock("./registry.js", () => ({ STUDIO_DRAWERS: drawers, STUDIO_PANELS: [] }));
const session = vi.hoisted(() => ({
  epoch: 0, gate: { kind: "offline" }, connection: {
    subscribeIdentity: () => () => undefined,
    call: (read: (api: unknown) => unknown) => read({
      send: async (method: string) => method === "GET" ? { receipts: [], total: 0 } : { ok: true, length: 0 }
    })
  }
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(), useConnection: () => session, useLive: () => false
}));

function Schedules({ close }: { close: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button");
  return <div ref={root} role="dialog" aria-modal="true" aria-label="Schedules"><button onClick={close}>Close Schedules</button></div>;
}

function Page() {
  const [schedules, setSchedules] = useState(false);
  return <>
    <header><button id="open-schedules" onClick={() => setSchedules(true)}>Schedules</button>
      {schedules && <Schedules close={() => setSchedules(false)} />}</header>
    <EntryView route={{ kind: "entry", entryId: "entry", runId: undefined, xray: 0 }} entryId="entry" navigate={() => undefined}
      theme="light" onThreadChange={() => undefined} />
  </>;
}

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return { length: this.isConnected && this.closest("[hidden]") === null ? 1 : 0 } as DOMRectList;
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  drawers.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(width: number) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-width") ? width >= Number(query.match(/\d+/)?.[0])
    : width <= Number(query.match(/\d+/)?.[0]), addEventListener() {}, removeEventListener() {} }));
  let resolve!: (view: typeof AuditDrawer) => void, reject!: (error: Error) => void;
  const Drawer = lazyChunk<DrawerProps>(() => new Promise((done, fail) => { resolve = done; reject = fail; }), {
    label: "Run record", Shell: (props) => <DrawerChunkShell {...props} title="Run record" />
  });
  drawers.push({ id: "audit", label: "Run record", Drawer });
  await act(async () => { root.render(<Page />); });
  return { load: () => act(async () => { resolve(AuditDrawer); }), fail: () => act(async () => { reject(new Error("chunk unavailable")); }) };
}

const requestRecord = () => act(async () => { openStudioDrawer("audit"); });
const shellClose = () => host.querySelector<HTMLButtonElement>('[aria-label="Close run record"]')!;
async function openSchedules() {
  const opener = host.querySelector<HTMLButtonElement>("#open-schedules")!;
  await act(async () => { opener.focus(); opener.click(); });
  const close = host.querySelector<HTMLButtonElement>('[aria-label="Schedules"] button')!;
  expect(document.activeElement).toBe(close);
  return close;
}

it("defers Run record retry focus while Schedules covers it and focus is on the body", async () => {
  const { fail } = await mount(1440);
  await requestRecord();
  const close = shellClose();
  expect(document.activeElement).toBe(close);
  const schedules = await openSchedules();
  schedules.blur();
  expect(document.activeElement).toBe(document.body);

  // Try again comes with the last attempt's failure; the chunk tries the two before it again by itself.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await fail();
    for (let attempt = 2; attempt <= 3; attempt++) {
      await act(async () => { vi.advanceTimersByTime(2_000); });
      await fail();
    }
  } finally { vi.useRealTimers(); }
  const retry = host.querySelector<HTMLButtonElement>('[data-testid="chunk-retry"]');
  expect(retry?.textContent).toBe("Try again");
  expect(document.activeElement === document.body, "Try again takes focus behind Schedules").toBe(true);
  close.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(document.activeElement).toBe(document.body);

  await act(async () => { schedules.click(); });
  close.focus();
  expect(document.activeElement).toBe(retry);
  close.focus();
  expect(document.activeElement).toBe(close);
});

it("leaves body focus alone when an already loaded Run record opens under Schedules", async () => {
  const { load } = await mount(1440);
  await load();
  const schedules = await openSchedules();
  schedules.blur();
  expect(document.activeElement).toBe(document.body);

  await requestRecord();
  expect(host.querySelector('[data-testid="audit-drawer"]')).not.toBeNull();
  expect(document.activeElement === document.body, "Loaded Run record Close takes focus behind Schedules").toBe(true);
});

it("leaves focus in Schedules when Run record reveals the narrow map pane", async () => {
  await mount(390);
  const map = host.querySelector<HTMLElement>('[data-testid="map-pane"]')!;
  expect(map.hidden).toBe(true);
  const schedules = await openSchedules();

  await requestRecord();
  expect(map.hidden).toBe(false);
  expect(map.contains(shellClose())).toBe(true);
  expect(document.activeElement === schedules, "Narrow map pane focuses the drawer behind Schedules").toBe(true);
});
