// @vitest-environment jsdom
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useModalFocus } from "../app/useModalFocus.js";
import { useRoute } from "../router/useRoute.js";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: () => new Promise(() => undefined) }, epoch: 1 }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

function Schedules({ close }: { close: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  useModalFocus(root, close, "button");
  return <div ref={root} role="dialog" aria-modal="true" aria-label="Schedules">
    <button onClick={close}>Close Schedules</button><button>New schedule</button>
  </div>;
}

function Page() {
  const [route] = useRoute();
  const [schedules, setSchedules] = useState(true);
  const { Drawer } = checkpointCompareDrawer;
  return <>
    <header>{schedules && <Schedules close={() => setSchedules(false)} />}</header>
    {route.kind === "thread" && route.compare !== undefined && <Drawer close={() => undefined}
      entryId="tree" threadId={route.threadId} runId={route.runId} run={undefined} focus={undefined} />}
  </>;
}

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList;
  });
  window.history.replaceState(null, "", "#/t/thread?run=run-a");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function key(name: string) {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  });
}

it.each(["body", "Schedules"])("opens a comparison link beneath Schedules with focus on %s", async (focus) => {
  await act(async () => root.render(<Page />));
  const schedules = host.querySelector('[aria-label="Schedules"]')!;
  const [closeSchedules, newSchedule] = schedules.querySelectorAll("button");
  if (focus === "body") closeSchedules!.blur();
  const focused = focus === "body" ? document.body : closeSchedules;
  expect(document.activeElement).toBe(focused);

  await act(async () => {
    window.history.replaceState(null, "", "#/t/thread?run=run-a&cmp=run-a,a1,run-b,b1");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  const compareClose = host.querySelector('[data-testid="checkpoint-compare-close"]');
  expect(compareClose).not.toBeNull();
  expect(document.activeElement, "Compare must not take focus from the covered page").toBe(focused);
  await key("Tab");
  expect(document.activeElement, "Tab belongs to Schedules").toBe(focus === "body" ? closeSchedules : newSchedule);
  if (focus === "body") closeSchedules!.blur();
  await key("Escape");
  expect(schedules.isConnected, "Escape closes Schedules first").toBe(false);
  expect(compareClose?.isConnected).toBe(true);
  expect(document.activeElement).toBe(compareClose);
  await key("Tab");
  expect(document.activeElement).toBe(host.querySelector('[data-testid="compare-same-thread"]'));
  await key("Escape");
  expect(compareClose?.isConnected).toBe(false);
});
