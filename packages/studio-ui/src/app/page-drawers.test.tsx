// @vitest-environment jsdom
// What is asked for where no page of a run is open is opened by the page itself, and a record asked for from inside a sheet
// stands over it. The real events and the real place for them; the drawers themselves are stand-ins.
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  onDrawerRequest,
  openRecordOver,
  openStudioDrawer,
  type DrawerRequest,
} from "../interrupts/drawer-events.js";
import { PageDrawers } from "./PageDrawers.js";
import type { DrawerProps } from "./registry.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const stand = vi.hoisted(() => (id: string) => ({
  id,
  label: id,
  Drawer: ({ runId, threadId, focus, over, close }: DrawerProps) => (
    <div data-testid="drawer" data-of={[id, runId, threadId, focus, over].join("|")}>
      <button type="button" onClick={close}>
        Close
      </button>
    </div>
  ),
}));
vi.mock("../annotation-queues/registrations.js", () => ({
  reviewDrawer: stand("review"),
  addToQueueDrawer: stand("add-to-queue"),
}));
vi.mock("../receipts/audit-menu.js", () => ({ auditDrawer: stand("audit") }));

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const shown = () =>
  [...host.querySelectorAll<HTMLElement>('[data-testid="drawer"]')].map((node) => node.dataset.of);
const run = (work: () => void) => act(async () => work());

/** An open page of a run: it takes the drawers it knows. */
function RunPage({ takes }: { readonly takes: (request: DrawerRequest) => boolean }) {
  useEffect(() => onDrawerRequest(takes), [takes]);
  return null;
}

describe("a drawer asked for where no page of a run is open", () => {
  it("opens the queue that was named, a run's record and the chooser of a queue", async () => {
    await run(() => root.render(<PageDrawers />));
    await run(() => openStudioDrawer("review", "queue_1"));
    expect(shown()).toEqual(["review|||queue_1|true"]);
    await run(() => openStudioDrawer("add-to-queue", undefined, "run_2", null));
    expect(shown()).toEqual(["add-to-queue|run_2|||true"]);
    await run(() => host.querySelector("button")!.click());
    await run(() => openStudioDrawer("audit", undefined, "run_1", "thread_1"));
    expect(shown()).toEqual(["audit|run_1|thread_1||true"]);
    await run(() => host.querySelector("button")!.click());
    expect(shown()).toEqual([]);
  });

  it("keeps the review that is open here while a run's record stands over it", async () => {
    await run(() => root.render(<PageDrawers />));
    await run(() => openStudioDrawer("review", "queue_1"));
    const review = host.querySelector('[data-testid="drawer"]');
    await run(() => openRecordOver("run_1", "thread_1"));
    expect(shown()).toEqual(["review|||queue_1|true", "audit|run_1|thread_1||true"]);
    await run(() => host.querySelectorAll("button")[1]!.click());
    expect(shown()).toEqual(["review|||queue_1|true"]);
    expect(host.querySelector('[data-testid="drawer"]')).toBe(review);
  });

  it("closes with the page it was opened on, and opens nothing it does not know", async () => {
    await run(() => root.render(<PageDrawers />));
    await run(() => openStudioDrawer("review"));
    await run(() => window.dispatchEvent(new Event("hashchange")));
    expect(shown()).toEqual([]);
    await run(() => openStudioDrawer("trace", undefined, "run_1"));
    expect(shown()).toEqual([]);
  });

  it("is left to an open page of a run, which can pass it on", async () => {
    const takes = vi.fn((request: DrawerRequest) => request.drawer === "audit");
    await run(() =>
      root.render(
        <>
          <RunPage takes={takes} />
          <PageDrawers />
        </>,
      ),
    );
    await run(() => openStudioDrawer("audit", undefined, "run_1"));
    expect(takes).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual([]);
    await run(() => openStudioDrawer("review", "queue_1"));
    expect(shown()).toEqual(["review|||queue_1|true"]);
  });
});

it("a record asked for over a sheet never goes to the page behind it", async () => {
  const takes = vi.fn(() => true);
  await run(() =>
    root.render(
      <>
        <RunPage takes={takes} />
        <PageDrawers />
      </>,
    ),
  );
  await run(() => openRecordOver("run_1", null));
  expect(takes).not.toHaveBeenCalled();
  expect(shown()).toEqual(["audit|run_1|||true"]);
});
