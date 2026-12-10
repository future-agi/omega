// @vitest-environment jsdom
// R6-3: below 1024 px, closing a drawer that took the map pane's place gives focus back to its opener (or the Map
// button) only while nothing is shown over the page.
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

// Asked for from a control on the page (a turn's ⋯ in the app), which is the opener the pane gives focus back to.
const requestRecord = () => act(async () => { host.querySelector<HTMLButtonElement>("#open-schedules")!.focus(); openStudioDrawer("audit"); });
const shellClose = () => host.querySelector<HTMLButtonElement>('[aria-label="Close run record"]')!;
async function openSchedules() {
  const opener = host.querySelector<HTMLButtonElement>("#open-schedules")!;
  await act(async () => { opener.focus(); opener.click(); });
  const close = host.querySelector<HTMLButtonElement>('[aria-label="Schedules"] button')!;
  expect(document.activeElement).toBe(close);
  return close;
}

it("leaves focus in Schedules when Run record closes below it in the narrow map pane", async () => {
  await mount(390);
  const map = host.querySelector<HTMLElement>('[data-testid="map-pane"]')!;
  await requestRecord();
  expect(map.hidden).toBe(false);
  const schedules = await openSchedules();

  await act(async () => { shellClose().click(); });
  expect(host.querySelector('[aria-label="Close run record"]')).toBeNull();
  expect(document.activeElement === schedules, "Closing the covered drawer moves focus behind Schedules").toBe(true);
});

it("leaves body focus alone when Run record closes below a shown Schedules sheet in the narrow map pane", async () => {
  await mount(390);
  await requestRecord();
  const schedules = await openSchedules();
  schedules.blur();
  expect(document.activeElement).toBe(document.body);

  await act(async () => { shellClose().click(); });
  expect(host.querySelector('[aria-label="Close run record"]')).toBeNull();
  expect(document.activeElement === document.body, "Closing the covered drawer moves focus behind Schedules").toBe(true);
});

it("gives focus back to the page when Run record closes in the narrow map pane with nothing over it", async () => {
  await mount(390);
  await requestRecord();
  await act(async () => { shellClose().click(); });
  expect(host.querySelector('[aria-label="Close run record"]')).toBeNull();
  expect(document.activeElement).toBe(host.querySelector("#open-schedules"));
});
