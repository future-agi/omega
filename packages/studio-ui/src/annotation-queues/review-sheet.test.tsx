// The Review sheet: lists annotation queues, creates and deletes them, and opens the reviewer for one.
// Tests were authored before the sheet existed; each resolves the sheet through the registry so it fails by name.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import type { DrawerRegistration } from "../app/registry.js";
import { STUDIO_DRAWERS, STUDIO_MENU_ITEMS } from "../app/registry.js";
import { ReviewSheet } from "./ReviewSheet.js";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";

const h = vi.hoisted(() => ({ readOnly: false, ready: true, close: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: h.ready ? "ready" : "unreachable" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("./QueueReviewer.js", () => ({
  QueueReviewer: ({ queue, onBack, readOnly }: { queue: StudioAnnotationQueue; onBack: () => void; readOnly?: boolean }) =>
    <div data-testid="reviewer" data-queue-id={queue.id} data-read-only={String(readOnly === true)}>
      <button type="button" data-testid="reviewer-back" onClick={onBack}>Back</button>
    </div>
}));

const PROTOCOL = "studio-annotation-queue/1";
const queue = (id: string, name: string, counts: { pending: number; done: number } | null, description: string | null = null): StudioAnnotationQueue => ({
  protocol: PROTOCOL, id, name, description, instructions: null, feedbackKeys: null, createdAt: "2026-11-19T10:00:00.000Z", actor: "me", counts
} as StudioAnnotationQueue);
const newest = queue("q_new", "Tone check", { pending: 3, done: 5 }, "Is the reply polite?");
const older = queue("q_old", "Refund review", { pending: 0, done: 12 });
const oldest = queue("q_oldest", "Triage", { pending: 1, done: 0 });

let calls: { method: string; url: URL; body: unknown }[] = [];
let lists: Record<string, { items: StudioAnnotationQueue[]; nextCursor: string | null }> = {};
let listFailures = 0;
let createError: { status: number; code: string } | undefined;
let deleteErrors: { status: number; code: string }[] = [];
let gate: Promise<void> | undefined;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
  calls.push({ method, url, body });
  if (gate !== undefined && method === "GET") await gate;
  if (method === "GET" && url.pathname === "/studio/v1/annotation-queues") {
    if (listFailures > 0) { listFailures--; return json(500, { error: { code: "internal", message: "raw server words" } }); }
    const page = lists[url.searchParams.get("cursor") ?? ""] ?? { items: [], nextCursor: null };
    return json(200, { protocol: PROTOCOL, ...page });
  }
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues") {
    if (createError !== undefined) return json(createError.status, { error: { code: createError.code, message: "raw server words" } });
    const made = body as { name: string; description?: string };
    return json(201, { protocol: PROTOCOL, queue: queue("q_made", made.name, { pending: 0, done: 0 }, made.description ?? null) });
  }
  const one = /^\/studio\/v1\/annotation-queues\/([^/]+)$/.exec(url.pathname);
  if (method === "DELETE" && one !== null) {
    const error = deleteErrors.shift();
    if (error !== undefined && url.searchParams.get("force") !== "true") return json(error.status, { error: { code: error.code, message: "raw server words" } });
    return json(200, { protocol: PROTOCOL, id: decodeURIComponent(one[1]!), deleted: true });
  }
  return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
async function mount(settle = true) {
  const registration = STUDIO_DRAWERS.find((item) => item.id === "review");
  expect(registration, "Review sheet must be registered").toBeDefined();
  // The registered Drawer loads the sheet on first use; the test mounts the sheet itself.
  const Drawer: DrawerRegistration["Drawer"] = ReviewSheet;
  host = new ActionHost(() => <Drawer close={h.close} entryId="support-agent" runId={undefined} run={undefined} threadId={undefined} focus={undefined} {...(h.readOnly ? { readOnly: true } : {})} />);
  if (settle) await host.settle();
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
const rowIds = () => controls(host!.tree, "queues-row").map((row) => String(row.props["data-queue-id" as keyof typeof row.props]));
const listReads = () => calls.filter((call) => call.method === "GET" && call.url.pathname === "/studio/v1/annotation-queues");
const fill = (name: string, extra: { description?: string; instructions?: string } = {}) => {
  change(host!, "queue-name", name);
  if (extra.description !== undefined) change(host!, "queue-description", extra.description);
  if (extra.instructions !== undefined) change(host!, "queue-instructions", extra.instructions);
};
const change2 = (index: number, value: string) => {
  const field = controls(host!.tree, "criterion-scale")[index];
  if (field?.props.onChange === undefined) throw new Error(`Missing scale choice ${String(index)}`);
  field.props.onChange({ target: { value, checked: false } }); host!.render();
};
// Criteria rows: the first row exists after "Add another" is pressed or already shows when the form opens; tests add rows as needed.
const typeRow = (index: number, text: string) => {
  const field = controls(host!.tree, "criterion-label")[index];
  if (field?.props.onChange === undefined) throw new Error(`Missing criterion row ${String(index)}`);
  field.props.onChange({ target: { value: text, checked: false } }); host!.render();
};

beforeEach(() => {
  vi.clearAllMocks(); h.readOnly = false; h.ready = true; calls = []; listFailures = 0; createError = undefined; deleteErrors = []; gate = undefined;
  lists = { "": { items: [newest, older], nextCursor: "cursor-2" }, "cursor-2": { items: [oldest], nextCursor: null } };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Review sheet", () => {
  it("registers a view-only Review item that opens the sheet", () => {
    const item = STUDIO_MENU_ITEMS.find((candidate) => candidate.id === "review");
    expect(item).toBeDefined();
    expect(item!.label).toBe("Review…");
    const openDrawer = vi.fn();
    item!.select({ run: undefined, openDrawer, openRunOptions: vi.fn(), runAgain: vi.fn() });
    expect(openDrawer).toHaveBeenCalledWith("review");
  });

  it("lists queues in server order with name, description and counts in words", async () => {
    await mount();
    expect(listReads()).toHaveLength(1);
    expect(rowIds()).toEqual([newest.id, older.id]);
    const text = html();
    expect(text).toContain("Tone check");
    expect(text).toContain("Is the reply polite?");
    expect(text).toContain("5 of 8 reviewed - 3 to review");
    expect(text).toContain("12 of 12 reviewed - 0 to review");
  });

  it("shows no counts at all when the server hides them", async () => {
    lists[""] = { items: [queue("q_scoped", "Scoped queue", null)], nextCursor: null };
    await mount();
    const text = html();
    expect(text).toContain("Scoped queue");
    expect(text).not.toContain("to review");
    expect(text).not.toMatch(/\b0 done\b|\bundefined\b|\bnull\b|NaN/);
  });

  it("shows a loading message while the list is read", async () => {
    const wait = deferred<void>(); gate = wait.promise;
    await mount();
    expect(html()).toContain("Loading");
    wait.resolve(); await host!.settle();
    expect(html()).not.toContain("Loading");
    expect(rowIds()).toEqual([newest.id, older.id]);
  });

  it("shows the empty state with a New queue button and what a queue is", async () => {
    lists[""] = { items: [], nextCursor: null };
    await mount();
    expect(html()).toContain("No review queues.");
    expect(html().toLowerCase()).toContain("queue is");
    expect(controls(host!.tree, "queues-new")).toHaveLength(1);
    expect(rowIds()).toEqual([]);
  });

  it("shows an error in words and Retry reads the list again", async () => {
    listFailures = 1;
    await mount();
    expect(html()).toContain("role=\"alert\"");
    expect(html()).not.toContain("raw server words");
    expect(rowIds()).toEqual([]);
    click(host!, "queues-retry");
    await host!.settle();
    expect(listReads()).toHaveLength(2);
    expect(rowIds()).toEqual([newest.id, older.id]);
    expect(controls(host!.tree, "queues-retry")).toHaveLength(0);
  });

  it("Load more sends the cursor and appends the next page", async () => {
    await mount();
    click(host!, "queues-more");
    await host!.settle();
    expect(listReads().at(-1)!.url.searchParams.get("cursor")).toBe("cursor-2");
    expect(rowIds()).toEqual([newest.id, older.id, oldest.id]);
    expect(controls(host!.tree, "queues-more")).toHaveLength(0);
  });

  it("New queue with a bad name shows the rule in words and sends nothing", async () => {
    await mount();
    click(host!, "queues-new");
    fill("-bad name!");
    expect(html()).toContain("starting with a letter or digit");
    click(host!, "queue-create");
    await host!.settle();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("New queue refuses an empty name without sending", async () => {
    await mount();
    click(host!, "queues-new");
    click(host!, "queue-create");
    await host!.settle();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    expect(html()).toContain("role=\"alert\"");
  });

  it("New queue posts the trimmed fields and the criteria as feedback keys, and lists the new queue first", async () => {
    await mount();
    click(host!, "queues-new");
    fill("  Safety: round 2  ", { description: "Check safety", instructions: "Mark unsafe replies" });
    typeRow(0, "Helpful");
    click(host!, "criterion-add");
    typeRow(1, "Answer quality");
    change2(1, "1-5");
    click(host!, "criterion-add");
    click(host!, "queue-create");
    await host!.settle();
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({ name: "Safety: round 2", description: "Check safety", instructions: "Mark unsafe replies", feedbackKeys: ["Helpful", "Answer_quality:1-5"] });
    expect(rowIds()[0]).toBe("q_made");
    expect(controls(host!.tree, "queue-create")).toHaveLength(0);
  });

  it("New queue leaves out empty optional fields", async () => {
    await mount();
    click(host!, "queues-new");
    fill("Plain");
    click(host!, "queue-create");
    await host!.settle();
    expect(calls.find((call) => call.method === "POST")!.body).toEqual({ name: "Plain" });
  });

  it("a taken name says so in words and keeps the form", async () => {
    createError = { status: 409, code: "queue_exists" };
    await mount();
    click(host!, "queues-new");
    fill("Tone check");
    click(host!, "queue-create");
    await host!.settle();
    expect(html()).toContain("already");
    expect(html()).not.toContain("raw server words");
    expect(controls(host!.tree, "queue-create")).toHaveLength(1);
    expect(rowIds()).toEqual([newest.id, older.id]);
  });

  it("delete confirms first, then sends the delete and removes the row", async () => {
    await mount();
    click(host!, "queue-delete", 1);
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    expect(html()).toContain("Delete this queue?");
    click(host!, "queue-delete-confirm");
    await host!.settle();
    const deletes = calls.filter((call) => call.method === "DELETE");
    expect(deletes.map((call) => call.url.pathname)).toEqual([`/studio/v1/annotation-queues/${older.id}`]);
    expect(deletes[0]!.url.searchParams.has("force")).toBe(false);
    expect(rowIds()).toEqual([newest.id]);
  });

  it("Keep it cancels a delete", async () => {
    await mount();
    click(host!, "queue-delete", 0);
    click(host!, "queue-delete-keep");
    expect(html()).not.toContain("Delete this queue?");
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("a refused delete for a scoped caller says nothing was deleted and offers no force", async () => {
    lists[""] = { items: [queue("q_scoped", "Scoped queue", null)], nextCursor: null };
    deleteErrors = [{ status: 409, code: "queue_not_empty" }];
    await mount();
    click(host!, "queue-delete");
    click(host!, "queue-delete-confirm");
    await host!.settle();
    expect(html()).toContain("This queue still has runs waiting for review, or some items are outside your access. Nothing was deleted.");
    expect(controls(host!.tree, "queue-delete-force")).toHaveLength(0);
    expect(rowIds()).toEqual(["q_scoped"]);
  });

  it("a queue with runs waiting is deleted with one confirm that says how many leave with it", async () => {
    deleteErrors = [{ status: 409, code: "queue_not_empty" }];
    await mount();
    click(host!, "queue-delete", 0);
    expect(html()).toMatch(/3 runs? still waiting for review (is|are) removed from the queue; the runs stay\./);
    expect(controls(host!.tree, "queue-delete-force")).toHaveLength(0);
    click(host!, "queue-delete-confirm");
    await host!.settle();
    const deletes = calls.filter((call) => call.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url.searchParams.get("force")).toBe("true");
    expect(rowIds()).toEqual([older.id]);
  });

  it("a queue with nothing waiting is deleted without force", async () => {
    await mount();
    click(host!, "queue-delete", 1);
    expect(html()).not.toMatch(/still waiting for review/);
    click(host!, "queue-delete-confirm");
    await host!.settle();
    expect(calls.filter((call) => call.method === "DELETE")[0]!.url.searchParams.has("force")).toBe(false);
  });

  it("a delete the server still refuses offers Delete anyway, which sends force", async () => {
    deleteErrors = [{ status: 409, code: "queue_not_empty" }];
    await mount();
    click(host!, "queue-delete", 1);
    click(host!, "queue-delete-confirm");
    await host!.settle();
    expect(html()).toContain("Nothing was deleted.");
    expect(rowIds()).toEqual([newest.id, older.id]);
    click(host!, "queue-delete-force");
    await host!.settle();
    const deletes = calls.filter((call) => call.method === "DELETE");
    expect(deletes).toHaveLength(2);
    expect(deletes[1]!.url.searchParams.get("force")).toBe("true");
    expect(rowIds()).toEqual([newest.id]);
  });

  it("Review opens the reviewer for that queue, and Back returns to a refreshed list", async () => {
    await mount();
    click(host!, "queue-review", 1);
    expect((controls(host!.tree, "reviewer")[0]!.props as ControlPropsLike)["data-queue-id"]).toBe(older.id);
    expect(controls(host!.tree, "queues-row")).toHaveLength(0);
    lists[""] = { items: [newest, { ...older, counts: { pending: 0, done: 13 } } as StudioAnnotationQueue], nextCursor: null };
    click(host!, "reviewer-back");
    await host!.settle();
    expect(controls(host!.tree, "reviewer")).toHaveLength(0);
    expect(listReads()).toHaveLength(2);
    expect(html()).toContain("13 of 13 reviewed - 0 to review");
  });

  it("read-only hides New queue and Delete but still lists and reviews", async () => {
    h.readOnly = true;
    await mount();
    expect(rowIds()).toEqual([newest.id, older.id]);
    expect(controls(host!.tree, "queues-new")).toHaveLength(0);
    expect(controls(host!.tree, "queue-delete")).toHaveLength(0);
    expect(controls(host!.tree, "queue-review")).toHaveLength(2);
    click(host!, "queue-review", 0);
    expect((controls(host!.tree, "reviewer")[0]!.props as ControlPropsLike)["data-read-only"]).toBe("true");
  });

  it("Close closes the sheet", async () => {
    await mount();
    click(host!, "queues-close");
    expect(h.close).toHaveBeenCalled();
  });
});
type ControlPropsLike = Record<string, unknown>;

describe("delete warning words", () => {
  it("says what is kept and what is removed", async () => {
    await mount();
    click(host!, "queue-delete", 1);
    const shown = html();
    expect(shown).toContain("Kept: each run and the feedback on it (scores, comments and notes).");
    expect(shown).toContain("Removed: the queue, its list of runs and their review status.");
  });
});
