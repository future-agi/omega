// The Runs sheet: every run of the project (stateless ones too), newest first, filtered by status and paged, with delete.
// Tests were authored before the sheet existed; each resolves the sheet through the registry so it fails by name.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem, type StudioRunListPage } from "@omega/studio-protocol/client";
import { RunsSheet } from "./RunsSheet.js";
import type { DrawerRegistration } from "../app/registry.js";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { runMenuItems } from "../run-options/RunMenu.js";

const h = vi.hoisted(() => ({ readOnly: false, ready: true, deletesRuns: true, close: vi.fn(), openDrawer: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, epoch: 0, gate: { kind: h.ready ? "ready" : "unreachable" } }) }));
vi.mock("./RetentionNote.js", () => ({ RetentionNote: ({ of, rule }: { of: string; rule: boolean }) => <i>{`kept:${of}:${rule}`}</i> }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

const run = (id: string, status: StudioRunListItem["status"], threadId: string | null, entryId: string | null, seconds: number): StudioRunListItem => ({
  id, workflowId: `wf-${entryId ?? "none"}`, traceId: `trace-${id}`, status, createdAt: "2026-11-19T10:00:00.000Z",
  updatedAt: new Date(Date.parse("2026-11-19T10:00:00.000Z") + seconds * 1000).toISOString(), lastCheckpointId: null, threadId, entryId, project: null
});
const stateless = run("run_stateless_aaaa1111", "succeeded", null, "support-agent", 2.5);
const live = run("run_threaded_bbbb2222", "running", "thread-1", "support-agent", 1);
const failed = run("run_failed_cccc3333", "failed", "thread-2", "triage", 4);
let calls: { method: string; url: URL }[] = [];
let pages: Record<string, { runs: StudioRunListItem[]; total: number; nextOffset: number | null }> = {};
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  calls.push({ method, url });
  if (method === "GET" && url.pathname === "/studio/v1/runs") {
    const key = `${url.searchParams.get("status") ?? ""}@${url.searchParams.get("offset") ?? "0"}`;
    const page = pages[key] ?? { runs: [], total: 0, nextOffset: null };
    return new Response(JSON.stringify(page), { status: 200, headers: { "content-type": "application/json" } });
  }
  const deleting = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
  if (method === "DELETE" && deleting !== null) return new Response(JSON.stringify({ deleted: decodeURIComponent(deleting[1]!) }), { status: 200 });
  return new Response(JSON.stringify({ error: { code: "not_found", message: "Not in this fixture" } }), { status: 404 });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: h.deletesRuns } }; } };

let host: ActionHost | undefined;
async function mount() {
  const registration = STUDIO_DRAWERS.find((item) => item.id === "runs");
  expect(registration, "Runs sheet must be registered").toBeDefined();
  const Drawer: DrawerRegistration["Drawer"] = RunsSheet;
  host = new ActionHost(() => <Drawer close={h.close} entryId="support-agent" runId={undefined} run={undefined} threadId={undefined} focus={undefined} {...(h.readOnly ? { readOnly: true } : {})} />);
  await host.settle();
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
const rowIds = () => controls(host!.tree, "runs-row").map((row) => String(row.props["data-run-id" as keyof typeof row.props]));
const listReads = () => calls.filter((call) => call.method === "GET" && call.url.pathname === "/studio/v1/runs");

beforeEach(() => {
  // A row's open menu listens on the page for Esc and a press outside it.
  const listens = { addEventListener: () => undefined, removeEventListener: () => undefined };
  vi.stubGlobal("document", listens); vi.stubGlobal("window", listens);
  vi.clearAllMocks(); h.readOnly = false; h.ready = true; h.deletesRuns = true; calls = [];
  pages = {
    "@0": { runs: [stateless, live], total: 3, nextOffset: 2 },
    "@2": { runs: [failed], total: 3, nextOffset: null },
    "failed@0": { runs: [failed], total: 1, nextOffset: null }
  };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Runs sheet", () => {
  it("registers a view-only Runs item that opens the sheet without a run", () => {
    const item = STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "runs");
    expect(item, "Runs menu item must be registered").toBeDefined();
    expect(item!.label).toBe("Runs…");
    expect(item!.available(undefined)).toBe(true);
    expect(runMenuItems(STUDIO_MENU_ITEMS, true)).toContain(item);
    const openDrawer = vi.fn();
    item!.select({ run: undefined, openDrawer, openRunOptions: vi.fn(), runAgain: vi.fn() });
    expect(openDrawer).toHaveBeenCalledWith("runs");
  });

  it("opens the Runs sheet through its registered drawer", async () => {
    const registration = STUDIO_DRAWERS.find((item) => item.id === "runs");
    expect(registration, "Runs sheet must be registered").toBeDefined();
    const Drawer = registration!.Drawer;
    host = new ActionHost(() => <Drawer close={h.close} entryId="support-agent" runId={undefined} run={undefined} threadId={undefined} focus={undefined} />);
    await host.settle();
    expect(controls(host.tree, "runs-sheet")).toHaveLength(1);
    expect(rowIds()).toEqual([stateless.id, live.id]);
  });

  it("the sheet lists runs from GET /studio/v1/runs including a run with no thread", async () => {
    await mount();
    expect(listReads()).toHaveLength(1);
    expect(listReads()[0]!.url.searchParams.has("status")).toBe(false);
    expect(rowIds()).toEqual([stateless.id, live.id]);
    const text = html();
    expect(text).toContain("support-agent");
    expect(text).toContain("Succeeded");
    expect(text).toContain("Running");
    expect(text).toContain("2.5 s");
    // Rows speak in plain words: a title line, no thread ids, no raw time stamps.
    const visible = text.replace(/<[^>]*>/g, " ");
    expect(visible).toContain("Run ");
    expect(visible).not.toContain("No thread");
    expect(visible).not.toContain("thread-1");
    expect(visible).not.toContain(stateless.createdAt);
    expect(visible).toMatch(/ago|yesterday|Nov/);
  });

  it("says how long runs are kept under the list, and only what went when none is left", async () => {
    await mount();
    expect(html()).toContain("kept:runs:true");
    host!.unmount(); pages = {};
    await mount();
    expect(html()).toContain("kept:runs:false");
  });

  it("renders the exact start timestamp and relative time on the stateless row", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-19T10:03:00.000Z"));
    await mount();
    const row = controls(host!.tree, "runs-row").find((row) => row.props["data-run-id" as keyof typeof row.props] === stateless.id);
    expect(row).toBeDefined();
    const times = [...renderToStaticMarkup(row!).matchAll(/<time\b([^>]*)>([^<]*)<\/time>/g)];
    expect(times).toHaveLength(1);
    const [, attributes, label] = times[0]!;
    expect(attributes).toContain(` dateTime="${stateless.createdAt}"`);
    expect(attributes).toContain(' title="2026-11-19 10:00:00 UTC"');
    expect(label).toBe("3 min ago");
  });

  it("opens the run record for a row's run on that run's own thread", async () => {
    await mount();
    click(host!, "runs-row", 0);
    expect(h.openDrawer).toHaveBeenLastCalledWith("audit", undefined, stateless.id, null);
    click(host!, "runs-row", 1);
    expect(h.openDrawer).toHaveBeenLastCalledWith("audit", undefined, live.id, "thread-1");
  });

  it("opens Compare saved points on a row's run", async () => {
    await mount();
    // Compare saved points is an item of the row's ⋯ menu.
    click(host!, "run-actions", 1);
    click(host!, "runs-compare", 0);
    expect(h.openDrawer).toHaveBeenLastCalledWith("compare-checkpoints", undefined, live.id, "thread-1");
  });

  it("the status filter sends the status query", async () => {
    await mount();
    change(host!, "runs-status", "failed");
    await host!.settle();
    expect(listReads().at(-1)!.url.searchParams.get("status")).toBe("failed");
    expect(rowIds()).toEqual([failed.id]);
    expect(controls(host!.tree, "runs-more")).toHaveLength(0);
  });

  it("Load more sends the cursor", async () => {
    await mount();
    click(host!, "runs-more");
    await host!.settle();
    expect(listReads().at(-1)!.url.searchParams.get("offset")).toBe("2");
    expect(rowIds()).toEqual([stateless.id, live.id, failed.id]);
    expect(controls(host!.tree, "runs-more")).toHaveLength(0);
  });

  it("delete confirms then sends the delete op and removes the row", async () => {
    await mount();
    // Only a finished run offers delete: the running run's menu holds Compare saved points alone.
    expect(controls(host!.tree, "run-delete")).toHaveLength(0);
    click(host!, "run-actions", 1);
    expect(controls(host!.tree, "runs-compare")).toHaveLength(1);
    expect(controls(host!.tree, "run-delete")).toHaveLength(0);
    click(host!, "run-actions", 0);
    click(host!, "run-delete", 0);
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(html()).toContain("Delete this run?");
    click(host!, "run-delete-confirm");
    await host!.settle();
    const deletes = calls.filter((call) => call.method === "DELETE");
    expect(deletes.map((call) => call.url.pathname)).toEqual([`/studio/v1/runs/${stateless.id}`]);
    expect(rowIds()).toEqual([live.id]);
    expect(html()).toContain("Deleted run aaaa1111");
  });

  it("each row has a Run actions button with the ⋯ glyph; its menu holds Delete run and closes on a second press", async () => {
    await mount();
    const button = controls(host!.tree, "run-actions")[0]!;
    expect(button.props["aria-label" as keyof typeof button.props]).toBe("Run actions");
    expect(renderToStaticMarkup(button)).toContain("⋯");
    expect(html()).not.toContain("Delete run");
    click(host!, "run-actions", 0);
    expect(html()).toContain('role="menu"');
    expect(controls(host!.tree, "run-delete")).toHaveLength(1);
    expect(renderToStaticMarkup(controls(host!.tree, "run-delete")[0]!)).toContain("Delete run");
    click(host!, "run-actions", 0);
    expect(controls(host!.tree, "run-delete")).toHaveLength(0);
  });

  it("Keep it after opening the menu leaves the run in place", async () => {
    await mount();
    click(host!, "run-actions", 0); click(host!, "run-delete", 0); click(host!, "run-delete-keep");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(rowIds()).toEqual([stateless.id, live.id]);
    expect(controls(host!.tree, "run-delete-confirm")).toHaveLength(0);
  });

  it("a row body carries no raw run id", async () => {
    await mount();
    const body = renderToStaticMarkup(controls(host!.tree, "runs-row")[0]!);
    expect(body.replace(/<[^>]*>/g, " ")).not.toContain("run_aaaa1111");
    expect(body.replace(/<[^>]*>/g, " ")).not.toMatch(/thread|Thread/);
  });

  it("a store that does not delete runs shows no delete", async () => {
    h.deletesRuns = false;
    await mount();
    expect(rowIds()).toEqual([stateless.id, live.id]);
    expect(controls(host!.tree, "run-delete")).toHaveLength(0);
  });

  it("offers no Delete run in an open row menu when the store cannot delete runs", async () => {
    h.deletesRuns = false;
    await mount();
    click(host!, "run-actions", 0);
    expect(controls(host!.tree, "runs-compare")).toHaveLength(1);
    expect(controls(host!.tree, "run-delete")).toHaveLength(0);
    expect(html()).not.toContain("Delete run");
  });

  it("after a delete, Load more continues one earlier and offers no delete while the page loads", async () => {
    pages["@1"] = { runs: [failed], total: 2, nextOffset: null };
    await mount();
    click(host!, "run-actions", 0); click(host!, "run-delete", 0); click(host!, "run-delete-confirm"); await host!.settle();
    expect(html()).toContain("Showing 1 of 2");
    click(host!, "runs-more");
    expect(controls(host!.tree, "run-delete")).toHaveLength(0);
    await host!.settle();
    expect(listReads().at(-1)!.url.searchParams.get("offset")).toBe("1");
    expect(rowIds()).toEqual([live.id, failed.id]);
  });

  it("omits Delete run from open row menus while Load more is pending", async () => {
    const next = run("run_next_dddd4444", "succeeded", null, "triage", 4);
    pages["@0"] = { runs: [stateless, live, failed], total: 4, nextOffset: 3 };
    pages["@2"] = { runs: [next], total: 3, nextOffset: null };
    await mount();
    click(host!, "run-actions", 0); click(host!, "run-delete"); click(host!, "run-delete-confirm");
    await host!.settle();
    expect(rowIds()).toEqual([live.id, failed.id]);
    click(host!, "run-actions", 1);
    expect(controls(host!.tree, "run-delete")).toHaveLength(1);
    click(host!, "run-actions", 1);
    const page = deferred<StudioRunListPage>();
    const read = vi.spyOn(api, "listRuns").mockReturnValueOnce(page.promise);
    click(host!, "runs-more");
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ offset: 2 }));
    await host!.settle();
    for (const index of [0, 1]) {
      click(host!, "run-actions", index);
      expect(controls(host!.tree, "runs-compare")).toHaveLength(1);
      expect(controls(host!.tree, "run-delete")).toHaveLength(0);
    }
    page.resolve(pages["@2"]!);
    await host!.settle();
    expect(rowIds()).toEqual([live.id, failed.id, next.id]);
    expect(controls(host!.tree, "run-delete")).toHaveLength(1);
  });

  it("read-only shows no delete", async () => {
    h.readOnly = true;
    await mount();
    expect(rowIds()).toEqual([stateless.id, live.id]);
    click(host!, "run-actions", 0);
    expect(controls(host!.tree, "runs-compare")).toHaveLength(1);
    expect(controls(host!.tree, "run-delete")).toHaveLength(0);
  });
});
