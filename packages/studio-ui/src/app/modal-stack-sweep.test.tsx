// @vitest-environment jsdom
import type { StudioClient } from "@omega/studio-protocol/client";
import { act, useRef, useState, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { STUDIO_DRAWERS, type DrawerProps } from "./registry.js";
import type { useModalFocus } from "./useModalFocus.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const gate = { kind: "ready" }, epoch = 0;
  const api = {
    streamRunModes: () => ({ done: Promise.reject(new Error("No stream in this fixture")) }),
    streamDevOutput: () => ({ done: Promise.reject(new Error("No stream in this fixture")) }),
    listRuns: async () => ({ runs: [], nextOffset: null, total: 0 }),
    send: async (method: string, path: string) => {
      if (method === "GET" && path.endsWith("/model-need")) return {
        entryId: "entry", model: "fixture:model", ready: false,
        provider: { id: "fixture", name: "Fixture", keyLabel: "API key" }, alternatives: [], setupCommand: null
      };
      throw new Error(`No fixture for ${method} ${path}`);
    }
  } as unknown as StudioClient;
  const connection = {
    api, gate, epoch, info: { capabilities: ["model-keys"], project: { name: "Fixture" }, store: { deletesRuns: false } },
    call: async <T,>(read: (client: StudioClient) => Promise<T>) => read(api),
    report: () => undefined, subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
  };
  const value = { connection, gate, epoch };
  return { ...await original<typeof import("../connection/ConnectionProvider.js")>(),
    useConnection: () => value, useOptionalConnection: () => value };
});

const rows = [
  ...STUDIO_DRAWERS.map(({ id }) => ({ id, kind: "drawer" as const })),
  { id: "deploy", kind: "deploy" }, { id: "add-model", kind: "add-model" }
] as const;
type Row = typeof rows[number];

async function target(row: Row): Promise<{ Drawer: ComponentType<DrawerProps>; lazy: boolean; trigger?: string }> {
  if (row.kind === "deploy") {
    const { DeployTrigger } = await import("./deploy-menu.js");
    return { Drawer: DeployTrigger as unknown as ComponentType<DrawerProps>, lazy: true, trigger: ".header-deploy" };
  }
  if (row.kind === "add-model") {
    const { useModelGate } = await import("../add-model/useModelGate.js");
    function ModelProbe() {
      const { gate, sheet } = useModelGate();
      return <><button id="ask-model" onClick={() => void gate.beforeSend?.({ id: "entry", label: "Fixture agent" })}>Add a model</button>{sheet}</>;
    }
    return { Drawer: ModelProbe, lazy: true, trigger: "#ask-model" };
  }
  const { STUDIO_DRAWERS: freshDrawers } = await import("./registry.js");
  const { Drawer } = freshDrawers.find(({ id }) => id === row.id)!;
  return { Drawer, lazy: "shell" in Drawer };
}

let host: HTMLElement;
let root: Root;
let release: () => void;
const surfaceSelector = '[role="dialog"], section[aria-label]';
const schedulesSelector = '[aria-label="Schedules"]';

beforeAll(async () => { await vi.dynamicImportSettled(); });
beforeEach(() => {
  // Each focus case gets the real registrations with their chunk caches empty.
  vi.resetModules();
  const held = new Promise<void>((resolve) => { release = resolve; });
  // Gate the import, not the wrapper or the view. Both frames use the same real modal-stack module.
  vi.doMock("./lazy-chunk.js", async (original) => {
    const real = await original<typeof import("./lazy-chunk.js")>();
    const importChunk: typeof real.importChunk = async (retry, name, load) => {
      await held;
      return real.importChunk(retry, name, load);
    };
    return { ...real, importChunk };
  });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  vi.stubGlobal("fetch", async () => { throw new Error("Network disabled in this fixture"); });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  release();
  await vi.dynamicImportSettled();
  vi.doUnmock("./lazy-chunk.js");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Schedules({ close, useFocus }: { close: () => void; useFocus: typeof useModalFocus }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocus(ref, close, "button");
  return <div ref={ref} role="dialog" aria-modal="true" aria-label="Schedules">
    <button onClick={close}>Close Schedules</button><button>New schedule</button>
  </div>;
}

function surface(): HTMLElement | null {
  return host.querySelector<HTMLElement>(`#swept-surface :is(${surfaceSelector})`);
}

async function click(selector: string) {
  const button = host.querySelector<HTMLButtonElement>(selector)!;
  await act(async () => { button.focus(); button.click(); });
}

async function key(key: string, shiftKey = false) {
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
  });
}

async function startSchedules(bodyFocus: boolean) {
  await click("#open-schedules");
  const sheet = host.querySelector<HTMLElement>(schedulesSelector)!;
  const [first, last] = sheet.querySelectorAll("button");
  expect(document.activeElement).toBe(first);
  if (bodyFocus) first!.blur();
  expect(document.activeElement).toBe(bodyFocus ? document.body : first);
  return { sheet, first: first!, last: last! };
}

async function checkKeys(stage: string, bodyFocus: boolean, schedules: Awaited<ReturnType<typeof startSchedules>>) {
  const { sheet, first, last } = schedules;
  const drawer = surface();
  const position = (edge: HTMLButtonElement) => {
    if (bodyFocus) (document.activeElement as HTMLElement).blur();
    else edge.focus();
  };
  position(last);
  await key("Tab");
  expect.soft(document.activeElement === first, `${stage}: Tab goes to the first Schedules control`).toBe(true);
  position(first);
  await key("Tab", true);
  expect.soft(document.activeElement === last, `${stage}: Shift+Tab goes to the last Schedules control`).toBe(true);
  position(first);
  await key("Escape");
  expect.soft(sheet.isConnected, `${stage}: Escape closes Schedules`).toBe(false);
  expect.soft(drawer?.isConnected, `${stage}: Escape leaves the drawer mounted`).toBe(true);
}

async function focusInCoveredDrawer(sheet: HTMLElement, action: () => Promise<void>) {
  const entries: string[] = [];
  const track = ({ target }: FocusEvent) => {
    if (sheet.isConnected && target instanceof HTMLElement && surface()?.contains(target))
      entries.push(target.getAttribute("aria-label") ?? (target.textContent?.trim() || target.tagName));
  };
  document.addEventListener("focusin", track);
  try { await action(); }
  finally { document.removeEventListener("focusin", track); }
  return entries;
}

describe.each(rows)("$id covered by Schedules", (row) => {
  it.each([{ from: "Schedules", body: false }, { from: "body", body: true }])("keeps focus and keys with Schedules from $from", async ({ body }) => {
    const { useModalFocus } = await import("./useModalFocus.js");
    const { Drawer, lazy, trigger } = await target(row);
    function Page() {
      const [schedules, setSchedules] = useState(false), [open, setOpen] = useState(false);
      return <>
        <header><button id="open-schedules" onClick={() => setSchedules(true)}>Schedules</button>
          {schedules && <Schedules close={() => setSchedules(false)} useFocus={useModalFocus} />}</header>
        <button id="open-drawer" onClick={() => setOpen(true)}>Open drawer</button>
        <div id="swept-surface">{(open || trigger !== undefined) &&
          <Drawer close={() => setOpen(false)} entryId="entry" runId="run" run={undefined} threadId="thread" focus={undefined} />}</div>
      </>;
    }
    await act(async () => { root.render(<Page />); });
    await click(trigger ?? "#open-drawer");
    const initial = surface();
    expect(initial, "the registered surface rendered before Schedules").not.toBeNull();
    if (lazy) expect(initial?.getAttribute("aria-busy"), "the chunk shows its loading shell").toBe("true");

    const schedules = await startSchedules(body);
    const stage = lazy ? "loading shell" : "eager drawer";
    const initialFocus = await focusInCoveredDrawer(schedules.sheet, () => checkKeys(stage, body, schedules));
    expect.soft(initialFocus, `${stage}: focus stays out of the covered drawer`).toEqual([]);
    if (!lazy) return;

    const covering = await startSchedules(body);
    expect(initial?.isConnected, "the shell is mounted when its chunk resolves").toBe(true);
    const swapFocus = await focusInCoveredDrawer(covering.sheet,
      () => act(async () => { release(); await vi.dynamicImportSettled(); }));
    expect(initial?.isConnected, "the loaded chunk replaces its shell").toBe(false);
    expect(surface(), "the loaded drawer rendered").not.toBeNull();
    expect(surface()?.querySelector('[data-testid="chunk-retry"]'), "the chunk loaded successfully").toBeNull();
    expect.soft(swapFocus, "the loaded drawer took no focus behind Schedules").toEqual([]);
    if (body) expect.soft(surface()?.contains(document.activeElement), "body focus does not move into the loaded drawer").toBe(false);
    else expect.soft(document.activeElement === covering.first, "the chunk swap preserves Schedules focus").toBe(true);
    const loadedFocus = await focusInCoveredDrawer(covering.sheet, () => checkKeys("loaded drawer", body, covering));
    expect.soft(loadedFocus, "loaded drawer: focus stays out of the covered drawer").toEqual([]);
  });
});
