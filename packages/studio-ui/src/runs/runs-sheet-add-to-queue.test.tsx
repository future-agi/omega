// Runs sheet: pick runs with checkboxes and add them to a review queue.
// Test ids: runs-select (checkbox per row), runs-add-selected (toolbar), aq-select / aq-add from the picker.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { RunsSheet } from "./RunsSheet.js";
import type { DrawerRegistration } from "../app/registry.js";
import { STUDIO_DRAWERS } from "../app/registry.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";

const h = vi.hoisted(() => ({ readOnly: false, close: vi.fn(), openDrawer: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

const PROTOCOL = "studio-annotation-queue/1";
const run = (id: string): StudioRunListItem => ({
  id, workflowId: "wf-a", traceId: `trace-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:02.000Z",
  lastCheckpointId: null, threadId: null, entryId: "support-agent", project: null
});
const one = run("run_one_aaaa1111"), two = run("run_two_bbbb2222"), three = run("run_three_cccc3333");
let runs: StudioRunListItem[] = [];
let queuedInA: string[] = [];
let calls: { method: string; url: URL; body: unknown }[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
  if (method === "GET" && url.pathname === "/studio/v1/runs") return json(200, { runs, total: runs.length, nextOffset: null });
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues") {
    return json(200, { protocol: PROTOCOL, nextCursor: null, items: [{ protocol: PROTOCOL, id: "queue_a", name: "Review A", description: null, instructions: null, feedbackKeys: null, createdAt: "2026-11-19T10:00:00.000Z", actor: "local", counts: null }] });
  }
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues/queue_a/items") {
    return json(200, { protocol: PROTOCOL, nextCursor: null, items: queuedInA.map((runId, i) => ({ id: `item_${i}`, runId, status: "pending", addedAt: "2026-11-19T10:00:00.000Z", reviewedAt: null, reviewer: null })) });
  }
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_a/items") return json(200, { protocol: PROTOCOL, added: 2, skipped: [] });
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
async function mount() {
  const Drawer: DrawerRegistration["Drawer"] = RunsSheet;
  host = new ActionHost(() => <Drawer close={h.close} entryId="support-agent" runId={undefined} run={undefined} threadId={undefined} focus={undefined} {...(h.readOnly ? { readOnly: true } : {})} />);
  await host.settle();
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
const pickAt = (index: number, checked = true) => {
  const box = controls(host!.tree, "runs-select")[index];
  if (box?.props.onChange === undefined) throw new Error("Missing checkbox");
  box.props.onChange({ target: { value: "on", checked } }); host!.render();
};
const checkedStates = () => controls(host!.tree, "runs-select").map((box) => (box.props as { checked?: boolean }).checked === true);

beforeEach(() => { vi.clearAllMocks(); h.readOnly = false; calls = []; queuedInA = []; runs = [one, two, three]; });
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Runs sheet: add to a review queue", () => {
  it("each row has a labelled checkbox and the toolbar is hidden until one is selected", async () => {
    await mount();
    const boxes = controls(host!.tree, "runs-select");
    expect(boxes).toHaveLength(3);
    expect(html()).toContain("Select run aaaa1111");
    expect(html()).toContain("Select run bbbb2222");
    expect(controls(host!.tree, "runs-add-selected")).toHaveLength(0);
    expect(html()).not.toContain("to a review queue");
  });
  it("selecting runs shows the toolbar with the count and the queue picker", async () => {
    await mount();
    pickAt(0); pickAt(2);
    expect(controls(host!.tree, "runs-add-selected")).toHaveLength(1);
    expect(html()).toContain("Add 2 selected to a review queue");
    expect(controls(host!.tree, "aq-select")).toHaveLength(1);
    expect(checkedStates()).toEqual([true, false, true]);
    pickAt(0, false);
    expect(html()).toContain("Add 1 selected to a review queue");
    pickAt(2, false);
    expect(controls(host!.tree, "runs-add-selected")).toHaveLength(0);
  });
  it("selecting a run does not open its record", async () => {
    await mount();
    pickAt(1);
    expect(h.openDrawer).not.toHaveBeenCalled();
    click(host!, "runs-row", 0);
    expect(h.openDrawer).toHaveBeenLastCalledWith("audit", undefined, one.id, null);
  });
  it("adds the selected runs, then clears the selection and hides the toolbar", async () => {
    await mount();
    pickAt(0); pickAt(1); await host!.settle();
    change(host!, "aq-select", "queue_a");
    click(host!, "aq-add"); await host!.settle();
    const adds = calls.filter((call) => call.method === "POST");
    expect(adds).toHaveLength(1);
    expect(adds[0]!.body).toEqual({ runIds: [one.id, two.id] });
    expect(checkedStates()).toEqual([false, false, false]);
    expect(controls(host!.tree, "runs-add-selected")).toHaveLength(0);
  });
  it("says at most 100 runs can be added at once when more are selected", async () => {
    runs = Array.from({ length: 101 }, (_, i) => run(`run_${String(i).padStart(4, "0")}_${String(10000000 + i)}`));
    await mount();
    for (let i = 0; i < 101; i++) pickAt(i);
    expect(html()).toMatch(/at most 100/i);
  }, 20_000); // 101 picks, each rendering the 101-row sheet again: about 2 s on an idle machine; generous for a loaded one.
  it("read-only offers no checkboxes and no toolbar", async () => {
    h.readOnly = true;
    await mount();
    expect(controls(host!.tree, "runs-select")).toHaveLength(0);
    expect(controls(host!.tree, "runs-add-selected")).toHaveLength(0);
    expect(controls(host!.tree, "runs-row")).toHaveLength(3);
  });
  it("a run already in the chosen queue is left out of the add, with a plain line saying so", async () => {
    queuedInA = [one.id];
    await mount();
    for (let i = 0; i < 4; i++) await host!.settle();
    pickAt(0); pickAt(1); await host!.settle();
    change(host!, "aq-select", "queue_a");
    expect(html()).toContain("1 already in this queue");
    expect(html()).toContain("Add 1 run to queue");
    click(host!, "aq-add"); await host!.settle();
    const adds = calls.filter((call) => call.method === "POST");
    expect(adds).toHaveLength(1);
    expect(adds[0]!.body).toEqual({ runIds: [two.id] });
  });
  it("when every selected run is already in the queue the add button is off", async () => {
    queuedInA = [one.id];
    await mount();
    for (let i = 0; i < 4; i++) await host!.settle();
    pickAt(0); await host!.settle();
    change(host!, "aq-select", "queue_a");
    expect(html()).toContain("1 already in this queue");
    expect(controls(host!.tree, "aq-add")[0]!.props.disabled).toBe(true);
  });
  it("after an add the queued marks refresh", async () => {
    await mount();
    for (let i = 0; i < 4; i++) await host!.settle();
    const readsBefore = () => calls.filter((call) => call.method === "GET" && call.url.pathname.endsWith("/items")).length;
    const before = readsBefore();
    expect(before).toBeGreaterThan(0);
    pickAt(0); pickAt(1); await host!.settle();
    change(host!, "aq-select", "queue_a");
    queuedInA = [one.id, two.id];
    click(host!, "aq-add"); await host!.settle();
    for (let i = 0; i < 6; i++) await host!.settle();
    expect(readsBefore()).toBeGreaterThan(before);
    const visible = html().replace(/<[^>]*>/g, " ");
    expect(visible).toContain("In Review A");
  });
});
