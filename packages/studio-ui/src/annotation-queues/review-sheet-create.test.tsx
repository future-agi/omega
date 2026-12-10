// Review sheet, queue creation: "What should reviewers rate?" rows, validation in words, and criteria in the list.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { ReviewSheet } from "./ReviewSheet.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";

const h = vi.hoisted(() => ({ close: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("./QueueReviewer.js", () => ({ QueueReviewer: () => <div /> }));

const PROTOCOL = "studio-annotation-queue/1";
const queue = (id: string, name: string, feedbackKeys: string[] | null): StudioAnnotationQueue => ({
  protocol: PROTOCOL, id, name, description: null, instructions: null, feedbackKeys, createdAt: "2026-11-19T10:00:00.000Z", actor: "me", counts: { pending: 2, done: 7 }
} as StudioAnnotationQueue);

let calls: { method: string; body: unknown }[] = [];
let items: StudioAnnotationQueue[] = [];
let createError: { status: number; code: string } | undefined;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined;
  calls.push({ method, body });
  if (method === "GET") return json(200, { protocol: PROTOCOL, items, nextCursor: null });
  if (method === "POST" && url.pathname === "/studio/v1/annotation-queues") {
    if (createError !== undefined) return json(createError.status, { error: { code: createError.code, message: "raw server words" } });
    const made = body as { name: string; feedbackKeys?: string[] };
    return json(201, { protocol: PROTOCOL, queue: queue("q_made", made.name, made.feedbackKeys ?? null) });
  }
  return json(404, { error: { code: "not_found", message: "no" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return {}; } };

let host: ActionHost | undefined;
async function open() {
  host = new ActionHost(() => <ReviewSheet close={h.close} />);
  await host.settle();
  click(host, "queues-new");
}
const html = () => renderToStaticMarkup(host!.tree);
const posts = () => calls.filter((call) => call.method === "POST");
const rowsCount = () => controls(host!.tree, "criterion-label").length;
const edit = (testid: string, index: number, value: string) => {
  const field = controls(host!.tree, testid)[index];
  if (field?.props.onChange === undefined) throw new Error(`Missing ${testid} ${String(index)}`);
  field.props.onChange({ target: { value, checked: false } }); host!.render();
};
const type = (index: number, text: string) => edit("criterion-label", index, text);
const scale = (index: number, value: "thumbs" | "1-5") => edit("criterion-scale", index, value);
const addRows = (count: number) => { for (let i = 0; i < count; i++) click(host!, "criterion-add"); };

beforeEach(() => {
  vi.clearAllMocks(); calls = []; createError = undefined;
  items = [queue("q_a", "Existing", null)];
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("Review sheet queue creation", () => {
  it("shows a What should reviewers rate? section with a plain hint and no comma field", async () => {
    await open();
    const text = html();
    expect(text).toContain("What should reviewers rate?");
    expect(text).toContain("Add one line for each thing a reviewer judges, such as Helpful or Correct. Leave it empty for a simple thumbs up or down.");
    expect(text).not.toContain("Feedback keys");
    expect(text).not.toContain("separated by commas");
    expect(controls(host!.tree, "queue-keys")).toHaveLength(0);
  });

  it("starts with one row that has a What to rate field, a scale choice, Remove and Add another", async () => {
    await open();
    expect(rowsCount()).toBe(1);
    const text = html();
    expect(text).toContain("What to rate");
    expect(text).toContain("For example: Helpful");
    expect(text).toContain("Thumbs up or down");
    expect(text).toContain("1 to 5 (Poor to Excellent)");
    expect(text).toContain("Remove");
    expect(text).toContain("Add another");
    expect(text).toContain("<select");
    expect(controls(host!.tree, "criterion-scale")).toHaveLength(1);
    expect(controls(host!.tree, "criterion-remove")).toHaveLength(1);
  });

  it("Add another adds a row and Remove takes one away", async () => {
    await open();
    addRows(2);
    expect(rowsCount()).toBe(3);
    type(0, "A"); type(1, "B"); type(2, "C");
    click(host!, "criterion-remove", 1);
    expect(rowsCount()).toBe(2);
    expect(controls(host!.tree, "criterion-label").map((field) => field.props.value)).toEqual(["A", "C"]);
  });

  it("stops at 20 rows and says so in words", async () => {
    await open();
    addRows(25);
    expect(rowsCount()).toBe(20);
    expect(html()).toMatch(/20/);
    expect(html().toLowerCase()).toMatch(/up to 20|at most 20|no more than 20|limit/);
    const add = controls(host!.tree, "criterion-add");
    expect(add.length === 0 || add[0]!.props.disabled === true).toBe(true);
  });

  it("sends criteria as feedback keys: thumbs plain, 1 to 5 with a suffix, names converted", async () => {
    await open();
    change(host!, "queue-name", "Tone");
    type(0, "Helpful"); addRows(1);
    type(1, "Answer quality"); scale(1, "1-5");
    click(host!, "queue-create");
    await host!.settle();
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.body).toEqual({ name: "Tone", feedbackKeys: ["Helpful", "Answer_quality:1-5"] });
  });

  it("ignores empty rows and sends no feedbackKeys when all are empty", async () => {
    await open();
    change(host!, "queue-name", "Plain");
    addRows(2); type(1, "   ");
    click(host!, "queue-create");
    await host!.settle();
    expect(posts()[0]!.body).toEqual({ name: "Plain" });
  });

  it("refuses duplicate names in words and sends nothing", async () => {
    await open();
    change(host!, "queue-name", "Dup");
    type(0, "Helpful"); addRows(1); type(1, "Helpful"); scale(1, "1-5");
    click(host!, "queue-create");
    await host!.settle();
    expect(posts()).toHaveLength(0);
    expect(html()).toContain("role=\"alert\"");
    expect(html().toLowerCase()).toMatch(/twice|already|same|more than once|duplicate/);
    expect(html()).toContain("Helpful");
  });

  it("refuses a text that cannot become a name, with the plain rule", async () => {
    await open();
    change(host!, "queue-name", "Odd");
    type(0, "!!! ???");
    click(host!, "queue-create");
    await host!.settle();
    expect(posts()).toHaveLength(0);
    expect(html()).toContain("Use letters, digits, spaces, dots or dashes.");
  });

  it("keeps every typed value, rows and scales included, when the server refuses", async () => {
    createError = { status: 409, code: "queue_exists" };
    await open();
    change(host!, "queue-name", "Existing");
    type(0, "Helpful"); addRows(1); type(1, "Quality"); scale(1, "1-5");
    click(host!, "queue-create");
    await host!.settle();
    expect(posts()).toHaveLength(1);
    expect(html()).not.toContain("raw server words");
    expect(rowsCount()).toBe(2);
    expect(controls(host!.tree, "criterion-label").map((field) => field.props.value)).toEqual(["Helpful", "Quality"]);
    expect(controls(host!.tree, "criterion-scale").map((field) => field.props.value)).toEqual(["thumbs", "1-5"]);
    expect(controls(host!.tree, "queue-name")[0]!.props.value).toBe("Existing");
  });

  it("clears the rows after a queue is made so the next form starts fresh", async () => {
    await open();
    change(host!, "queue-name", "Fresh");
    type(0, "Helpful"); addRows(1);
    click(host!, "queue-create");
    await host!.settle();
    click(host!, "queues-new");
    expect(rowsCount()).toBe(1);
    expect(controls(host!.tree, "criterion-label")[0]!.props.value).toBe("");
  });

  it("explains a queue in one sentence and labels the optional fields in plain words", async () => {
    await open();
    const text = html();
    expect(text).toContain("A queue is");
    expect(text).toContain("Instructions for reviewers (optional)");
    expect(text).toContain("Description (optional)");
    expect(text).not.toMatch(/\b(now|never|until|yet|always|hosted|right now)\b/i);
  });

  it("lists each queue's criteria in words with counts", async () => {
    items = [queue("q_a", "Mixed", ["Helpful", "Quality:1-5"]), queue("q_b", "Spaced", ["Answer_quality:1-5"]), queue("q_c", "Bare", null)];
    host = new ActionHost(() => <ReviewSheet close={h.close} />);
    await host.settle();
    const text = html();
    expect(text).toContain("Rates: Helpful (thumbs), Quality (1 to 5)");
    expect(text).toContain("Rates: Answer quality (1 to 5)");
    expect(text.match(/Rates:/g)).toHaveLength(2);
    expect(text).toContain("7 of 9 reviewed - 2 to review");
  });
});
