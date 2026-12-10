// Adding runs to a review queue from where people look: a run's ⋯ menu, the Runs row's ⋯ menu, and an Add runs picker inside
// the queue. Confirmations stay on screen on a phone (390x844): the blank-Done alert sits in the pinned Done/Skip row, and
// "Added N to …" keeps clear of a pinned bar and links to the queue's first run. Node-only ActionHost over a fake fetch;
// jsdom draws no layout, so the stylesheets are read as written.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { Fragment, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { STUDIO_MENU_ITEMS } from "../app/registry.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { AddToQueue } from "./AddToQueue.js";
import { QueueReviewer } from "./QueueReviewer.js";
import { ReviewSheet } from "./ReviewSheet.js";

const h = vi.hoisted(() => ({ openDrawer: vi.fn(), onBack: vi.fn(), close: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: h.openDrawer }));

const dir = path.dirname(fileURLToPath(import.meta.url));
const PROTOCOL = "studio-annotation-queue/1";
const queueOf = (extra: Partial<StudioAnnotationQueue> = {}): StudioAnnotationQueue => ({
  protocol: PROTOCOL, id: "queue_1", name: "Support replies", description: null, instructions: null, feedbackKeys: null,
  createdAt: "2026-11-19T10:00:00.000Z", actor: "nikhil", counts: { pending: 0, done: 0 }, ...extra
} as StudioAnnotationQueue);
const listItem = (id: string, status = "succeeded") => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status, createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:05.000Z",
  lastCheckpointId: null, threadId: null, entryId: "support-agent", project: null
});
const claimOf = (itemId: string, runId: string) => ({
  protocol: PROTOCOL, item: { id: itemId, runId, status: "pending", addedAt: "2026-11-19T10:00:00.000Z", reviewedAt: null, reviewer: null }, run: listItem(runId)
});

type Reply = { status: number; body?: unknown };
let calls: { method: string; path: string; search: string; body: unknown }[] = [];
let claims: Reply[] = [];
let added: Reply = { status: 200, body: { protocol: PROTOCOL, added: 2, skipped: [] } };
const json = (reply: Reply) => reply.body === undefined ? new Response(null, { status: reply.status }) : new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  calls.push({ method, path: url.pathname, search: url.search, body });
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues") return json({ status: 200, body: { protocol: PROTOCOL, items: [queueOf()], nextCursor: null } });
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/next") return json(claims.shift() ?? { status: 204 });
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues/queue_1/items") return json(added);
  if (method === "GET" && url.pathname === "/studio/v1/runs") return json({ status: 200, body: { runs: [listItem("run_aaaa1111"), listItem("run_bbbb2222")], total: 2, nextOffset: null } });
  return json({ status: 404, body: { error: { code: "not_found", message: "Not in this fixture" } } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
const mountView = async (view: () => ReactElement) => { host = new ActionHost(() => <Fragment>{view()}</Fragment>); await settle(); return host; };
const settle = async () => { for (let i = 0; i < 4; i++) await host!.settle(); };
const html = () => renderToStaticMarkup(host!.tree);
const tick = (id: string, index: number) => {
  const control = controls(host!.tree, id)[index];
  if (control?.props.onChange === undefined) throw new Error(`Missing checkbox ${id}[${index}]`);
  control.props.onChange({ target: { value: "", checked: true } }); host!.render();
};
const itemAdds = () => calls.filter((call) => call.method === "POST" && call.path.endsWith("/items"));
const claimCalls = () => calls.filter((call) => call.path.endsWith("/next"));

function declarations(file: string, selector: string): Map<string, string> {
  const squeeze = (text: string) => text.replace(/\s+/g, " ").trim();
  const text = readFileSync(path.join(dir, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const found = new Map<string, string>();
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (!match[1]!.split(",").map(squeeze).includes(selector)) continue;
    for (const part of match[2]!.split(";")) { const colon = part.indexOf(":"); if (colon > 0) found.set(squeeze(part.slice(0, colon)), squeeze(part.slice(colon + 1))); }
  }
  return found;
}
const pixels = (value: string | undefined) => { const match = /^(\d+(?:\.\d+)?)px$/.exec(value ?? ""); return match === null ? 0 : Number(match[1]); };

beforeEach(() => { vi.clearAllMocks(); calls = []; claims = []; added = { status: 200, body: { protocol: PROTOCOL, added: 2, skipped: [] } }; });
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Adding runs to a review queue from the run, the Runs row and the queue", () => {
  it("offers Add to review queue in the run's ⋯ menu and in a ready-made Runs row item that opens the chooser for that one run", async () => {
    const item = STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "add-to-queue");
    expect(item?.label).toBe("Add to review queue…");
    const onSelect = vi.fn();
    const rowModule = "./AddToQueueRowItem.js";
    const { AddToQueueRowItem } = await import(/* @vite-ignore */ rowModule) as typeof import("./AddToQueueRowItem.js");
    await mountView(() => <AddToQueueRowItem runId="run_aaaa1111" threadId="thread-9" onSelect={onSelect} />);
    const row = controls(host!.tree, "run-add-to-queue")[0];
    expect(row?.props.className).toContain("runs-actions-item");
    expect(renderToStaticMarkup(row!)).toContain('role="menuitem"');
    expect(renderToStaticMarkup(row!)).toContain("Add to review queue…");
    click(host!, "run-add-to-queue");
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(h.openDrawer).toHaveBeenCalledWith("add-to-queue", undefined, "run_aaaa1111", "thread-9");
  });

  it("has an Add runs picker inside the queue: recent ended runs, ticked and added in place, then Review the first one starts the review", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_aaaa1111") }];
    await mountView(() => <QueueReviewer queue={queueOf()} onBack={h.onBack} />);
    click(host!, "reviewer-add-runs-open"); await settle();
    const listRead = calls.find((call) => call.method === "GET" && call.path === "/studio/v1/runs");
    expect(listRead?.search).toContain("status=succeeded%2Cfailed%2Ccancelled%2Cinterrupted");
    expect(controls(host!.tree, "reviewer-pick-run")).toHaveLength(2);
    tick("reviewer-pick-run", 0); tick("reviewer-pick-run", 1);
    expect(html()).toContain("Add 2 runs to Support replies");
    click(host!, "reviewer-pick-add"); await settle();
    expect(itemAdds()).toHaveLength(1);
    expect(itemAdds()[0]!.body).toEqual({ runIds: ["run_aaaa1111", "run_bbbb2222"] });
    expect(renderToStaticMarkup(controls(host!.tree, "reviewer-pick-result")[0]!)).toContain("Added 2 to Support replies.");
    expect(renderToStaticMarkup(controls(host!.tree, "reviewer-counts")[0]!)).toContain("0 of 2 reviewed, 2 waiting");
    click(host!, "reviewer-pick-review-first"); await settle();
    expect(claimCalls()).toHaveLength(1);
    expect(controls(host!.tree, "reviewer-run")).toHaveLength(1);
  });

  it("links Open the Runs list to the Runs page and closes the Review sheet, rather than stacking the Runs sheet on it", async () => {
    await mountView(() => <ReviewSheet close={h.close} focus="queue_1" />);
    click(host!, "reviewer-add-runs-open"); await settle();
    const link = controls(host!.tree, "reviewer-pick-runs")[0]!;
    expect(link.type).toBe("a");
    expect((link.props as { readonly href?: string }).href).toBe("#/runs");
    expect(renderToStaticMarkup(link)).toContain("Open the Runs list");
    (link.props.onClick as () => void)();
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.openDrawer).not.toHaveBeenCalledWith("runs");
  });

  it("links Added N to … to the queue's first run, and the Review sheet opened for that queue starts on its first run", async () => {
    await mountView(() => <AddToQueue runIds={["run_aaaa1111", "run_bbbb2222"]} />);
    click(host!, "aq-add"); await settle();
    const result = controls(host!.tree, "aq-result")[0]!;
    expect(result.props.className).toContain("aq-result");
    expect(renderToStaticMarkup(result)).toContain("Added 2 to Support replies.");
    click(host!, "aq-review-first");
    expect(h.openDrawer).toHaveBeenCalledWith("review", "queue_1");
    host!.unmount(); calls = [];
    claims = [{ status: 200, body: claimOf("item_a", "run_aaaa1111") }];
    await mountView(() => <ReviewSheet close={h.close} focus="queue_1" />);
    expect(controls(host!.tree, "reviewer")).toHaveLength(1);
    expect(claimCalls()).toHaveLength(1);
    expect(controls(host!.tree, "reviewer-run")).toHaveLength(1);
  });

  it("at 390 the blank-Done alert sits inside the pinned Done/Skip row, above the buttons, and Added N to … clears a pinned bar", async () => {
    claims = [{ status: 200, body: claimOf("item_a", "run_aaaa1111") }];
    await mountView(() => <QueueReviewer queue={queueOf({ counts: { pending: 1, done: 0 } })} onBack={h.onBack} />);
    click(host!, "reviewer-claim"); await settle();
    click(host!, "reviewer-done"); await settle();
    const bar = controls(host!.tree, "reviewer-actions")[0];
    expect(bar).toBeDefined();
    expect(bar!.props.className).toContain("reviewer-actions");
    const alert = controls(bar!.props.children, "reviewer-problem")[0];
    expect(alert, "the alert is drawn inside the pinned row").toBeDefined();
    expect(alert!.props.className).toContain("reviewer-alert");
    const barHtml = renderToStaticMarkup(bar!);
    expect(barHtml.indexOf("reviewer-problem")).toBeLessThan(barHtml.indexOf("reviewer-done"));
    // The pinned row is sticky at the bottom and the alert takes its own full-width line in it.
    expect(declarations("reviewer.css", ".reviewer-form .reviewer-actions").get("position")).toBe("sticky");
    expect(declarations("reviewer.css", ".reviewer-actions .reviewer-alert").get("flex")).toBe("1 0 100%");
    // A thing to rate scrolled to after a blank Done is not left under the pinned row (two 44px rows + padding).
    expect(pixels(declarations("reviewer.css", ".reviewer-key-row").get("scroll-margin-bottom"))).toBeGreaterThanOrEqual(120);
    // The Added N to … line keeps clear of a pinned bar or header when it is scrolled into view.
    const result = declarations("add-to-queue.css", ".add-to-queue .aq-result");
    expect(pixels(result.get("scroll-margin-bottom"))).toBeGreaterThanOrEqual(72);
    expect(pixels(result.get("scroll-margin-top"))).toBeGreaterThanOrEqual(56);
  });
});
