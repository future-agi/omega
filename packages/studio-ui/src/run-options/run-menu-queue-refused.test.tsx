// @vitest-environment jsdom
// The run bar's ⋯ menu offers "Add to review queue…" only to a caller whose list allows "queues:add": for one it refuses, the item is
// off (aria-disabled, the reason as its title and as a line of its own inside the row), and a click on it opens nothing and leaves the
// menu open. A caller who may add opens the chooser as before. Real RunMenu on a connection whose info names the caller; deterministic
// component interactions in jsdom, not browser evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addToQueueMenuItem } from "../annotation-queues/registrations.js";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { runFromView, type RunModel } from "../run/run-model.js";
import { RunMenu } from "./RunMenu.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });

const viewer: StudioCaller = { name: "Vera Viewer", kind: "user", may: [] };
const ada: StudioCaller = { name: "Ada Lovelace", kind: "user", may: ["run", "queues:add"] };
const REASON = CALLER_REFUSED_REASON["queues:add"];

function run(): RunModel {
  return runFromView({
    id: "run-1", workflowId: "support", traceId: "trace-1", status: "succeeded", entryId: "support", threadId: "thread-1",
    createdAt: "", updatedAt: "", startedAt: "", endedAt: "", output: null, supersteps: 0, steps: [], checkpoints: []
  });
}

async function show(caller: StudioCaller): Promise<{ page: HTMLElement; openDrawer: ReturnType<typeof vi.fn> }> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  vi.spyOn(connection.api, "send").mockResolvedValue({ projects: [] } as never);
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const openDrawer = vi.fn();
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <RunMenu items={[addToQueueMenuItem]} context={{ run: run(), openDrawer, openRunOptions: vi.fn(), runAgain: vi.fn() }} />
  </ConnectionProvider>));
  await act(async () => { host!.querySelector<HTMLButtonElement>('[data-testid="run-menu"]')!.click(); });
  return { page: host, openDrawer };
}
const item = (page: ParentNode) => page.querySelector<HTMLButtonElement>('[data-testid="run-menu-add-to-queue"]')!;

describe("the run menu's Add to review queue for a caller whose list refuses adding runs to queues", () => {
  it("is off, says why in its title and on a line of its own inside the row, and a click opens nothing", async () => {
    const { page, openDrawer } = await show(viewer);
    const control = item(page);
    expect(control.getAttribute("aria-disabled")).toBe("true");
    expect(control.getAttribute("title")).toBe(REASON);
    const note = control.querySelector('[data-testid="refused-note"]')!;
    expect(note.textContent).toBe(REASON);
    expect(note.classList.contains("quiet")).toBe(true);
    expect(control.getAttribute("aria-describedby")).toBe(note.id);
    await act(async () => { control.click(); });
    expect(openDrawer).not.toHaveBeenCalled();
    expect(page.querySelector('[role="menu"]')).not.toBeNull();
  });

  it("opens the chooser for a caller who may add runs to queues", async () => {
    const { page, openDrawer } = await show(ada);
    const control = item(page);
    expect(control.getAttribute("aria-disabled")).toBeNull();
    expect(control.getAttribute("title")).toBeNull();
    expect(control.querySelector('[data-testid="refused-note"]')).toBeNull();
    await act(async () => { control.click(); });
    expect(openDrawer).toHaveBeenCalledWith("add-to-queue");
    expect(page.querySelector('[role="menu"]')).toBeNull();
  });
});
