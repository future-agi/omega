// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DrawerProps } from "./registry.js";
import { RunDrawerHost, useRunDrawer } from "./run-drawer.js";
import { useModalFocus } from "./useModalFocus.js";

vi.mock("./registry.js", () => ({ STUDIO_DRAWERS: [{ id: "audit", label: "Run record", Drawer: ({ close }: DrawerProps) =>
  <aside className="drawer" role="dialog" aria-label="Run record"><button id="close-record" onClick={close}>Close record</button></aside>
}] }));

function Schedules() {
  const frame = useRef<HTMLDivElement>(null);
  useModalFocus(frame, undefined, "button");
  return <div ref={frame} role="dialog" aria-modal="true" aria-label="Schedules"><button id="new-schedule">New schedule</button></div>;
}

let dispose: (() => Promise<void>) | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // jsdom has no layout; Schedules is still shown with focus on the body.
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
});
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount() {
  let drawers!: ReturnType<typeof useRunDrawer>;
  function Page() {
    const [runId, setRunId] = useState("run_1");
    const [schedules, setSchedules] = useState(false);
    drawers = useRunDrawer(runId);
    return <>
      <button id="more" onClick={() => drawers.openDrawer("audit", undefined, runId)}>More for this turn</button>
      <a id="other-run" href="#run_2" onClick={(event) => { event.preventDefault(); setRunId("run_2"); }}>Another run</a>
      <button id="schedules" onClick={() => setSchedules(true)}>Schedules</button>
      {schedules && <Schedules />}
      <RunDrawerHost control={drawers} entryId="entry" runId={runId} threadId="thread_1" run={undefined} />
    </>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  dispose = async () => { await act(async () => root.unmount()); host.remove(); };
  await act(async () => root.render(<Page />));
  const get = (id: string) => host.querySelector<HTMLElement>(`#${id}`)!;
  const click = async (id: string) => { await act(async () => { get(id).focus(); get(id).click(); }); };
  await click("more");
  get("close-record").focus();
  expect(document.activeElement).toBe(get("close-record"));
  const dismiss = async (method: "script" | "navigation") => {
    await act(async () => { if (method === "script") drawers.close(); else get("other-run").click(); });
    expect(host.querySelector('[aria-label="Run record"]')).toBeNull();
  };
  return { get, click, dismiss };
}

describe.each(["script", "navigation"] as const)("closing Run record by %s", (method) => {
  it("leaves focus in Schedules", async () => {
    const { get, click, dismiss } = await mount();
    await click("schedules");
    expect(document.activeElement).toBe(get("new-schedule"));
    await dismiss(method);
    expect(document.activeElement).toBe(get("new-schedule"));
  });

  it("leaves body focus alone while Schedules covers the opener", async () => {
    const { get, click, dismiss } = await mount();
    await click("schedules");
    get("new-schedule").blur();
    expect(document.activeElement).toBe(document.body);
    await dismiss(method);
    expect(document.activeElement?.tagName).toBe("BODY");
  });

  it("leaves focus on a workspace link when no sheet is open", async () => {
    const { get, dismiss } = await mount();
    get("other-run").focus();
    await dismiss(method);
    expect(document.activeElement).toBe(get("other-run"));
  });

  it("restores the opener when removing the focused record with no sheet open", async () => {
    const { get, dismiss } = await mount();
    await dismiss(method);
    expect(document.activeElement).toBe(get("more"));
  });
});
