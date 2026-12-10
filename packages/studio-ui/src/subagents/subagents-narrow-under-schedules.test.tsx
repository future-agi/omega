// @vitest-environment jsdom
import { act, useRef, useState, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrawerChunkShell } from "../app/chunk-frame.js";
import { lazyChunk } from "../app/lazy-chunk.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { SubagentsDrawer } from "./SubagentsView.js";

vi.mock("../calls/useRunTrace.js", () => ({
  useRunTrace: () => ({ state: "ready", tree: { live: false, endedAt: null, subagents: [], nodes: [] }, reload: () => undefined })
}));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ decisions: [], known: {} }) }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: {}, epoch: 0 }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-width: 1199.98px)", media: query }));
  // jsdom has no layout, so give shown frames and their tab stops a client rect.
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
});
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Schedules({ close }: { close: () => void }): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button");
  return <div ref={root} role="dialog" aria-modal="true" aria-label="Schedules">
    <button onClick={close}>Close Schedules</button><button>New schedule</button>
  </div>;
}

async function press(key: string, shiftKey = false): Promise<void> {
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
  });
}

async function mount() {
  let release!: (view: typeof SubagentsDrawer) => void;
  const Chunk = lazyChunk<Parameters<typeof SubagentsDrawer>[0]>(() => new Promise((resolve) => { release = resolve; }), {
    label: "Subagents", Shell: ({ close, failed, retry }) => <DrawerChunkShell title="Subagents" close={close} failed={failed} retry={retry} />
  });
  function Page() {
    const [schedules, setSchedules] = useState(false);
    const [subagents, setSubagents] = useState(false);
    return <>
      <header><button id="open-schedules" onClick={() => setSchedules(true)}>Schedules</button>
        {schedules && <Schedules close={() => setSchedules(false)} />}</header>
      <main><button id="open-subagents" onClick={() => setSubagents(true)}>Subagents</button><textarea id="chat-input" /></main>
      {subagents && <Chunk close={() => setSubagents(false)} entryId="lead" runId="run_1" run={undefined} threadId={undefined} focus={undefined} />}
    </>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => { act(() => { root.unmount(); }); host.remove(); });
  await act(async () => { root.render(<Page />); });
  const click = async (selector: string) => {
    const trigger = host.querySelector<HTMLButtonElement>(selector)!;
    await act(async () => { trigger.focus(); trigger.click(); });
  };
  await click("#open-subagents");
  const shell = host.querySelector('aside[aria-label="Subagents"]')!;
  expect(shell.getAttribute("aria-busy")).toBe("true");
  await click("#open-schedules");
  const schedules = host.querySelector<HTMLElement>('[aria-label="Schedules"]')!;
  const [closeSchedules, newSchedule] = Array.from(schedules.querySelectorAll("button"));
  expect(document.activeElement).toBe(closeSchedules);
  const load = async () => {
    await act(async () => { release(SubagentsDrawer); });
    expect(shell.isConnected).toBe(false);
    const panel = host.querySelector<HTMLElement>('[data-testid="subagents-drawer"]')!;
    expect(panel.getAttribute("aria-modal")).toBe("true");
    return panel;
  };
  return { host, schedules, closeSchedules: closeSchedules!, newSchedule: newSchedule!, load };
}

it.each(["Schedules Close", "body"])("keeps Subagents from taking focus or Tab when it loads from %s focus", async (from) => {
  const { schedules, closeSchedules, newSchedule, load } = await mount();
  if (from === "body") closeSchedules.blur();
  await load();
  if (from === "body") {
    // The shell's cleanup may hand body focus to the top sheet. Exercise Tab from the body either way.
    expect([document.body, closeSchedules]).toContain(document.activeElement);
    closeSchedules.blur();
  } else {
    expect(document.activeElement).toBe(closeSchedules);
  }
  await press("Tab");
  expect(document.activeElement).toBe(from === "body" ? closeSchedules : newSchedule);
  await press("Tab", true);
  expect(document.activeElement).toBe(from === "body" ? newSchedule : closeSchedules);
  await act(async () => { (document.activeElement as HTMLElement).blur(); });
  await press("Escape");
  expect(schedules.isConnected).toBe(false);
});

it("leaves the Schedules header interactive and resumes Subagents modality after Schedules closes", async () => {
  const { host, schedules, load } = await mount();
  const panel = await load();
  const header = host.querySelector("header")!;
  const chat = host.querySelector("main")!;
  expect(schedules.closest("[inert], [aria-hidden='true']")).toBeNull();
  expect(chat.hasAttribute("inert")).toBe(false);
  await press("Escape");
  expect(schedules.isConnected).toBe(false);
  expect(panel.isConnected).toBe(true);
  await press("Tab");
  expect(panel.contains(document.activeElement)).toBe(true);
  expect(chat.hasAttribute("inert")).toBe(true);
  expect(header.hasAttribute("inert")).toBe(true);
  await press("Escape");
  expect(panel.isConnected).toBe(false);
  expect(chat.hasAttribute("inert")).toBe(false);
  expect(header.hasAttribute("inert")).toBe(false);
});
