// Runs sheet rows in plain words: title line from the run's input, agent, relative time (exact time in a title attribute), status;
// "In <queue>" marks for runs already queued, and a muted line when the queues cannot be read.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { RunsSheet } from "./RunsSheet.js";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";

const h = vi.hoisted(() => ({ close: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: vi.fn() }));

const PROTOCOL = "studio-annotation-queue/1";
const CREATED = "2026-11-19T10:00:00.000Z";
const run = (id: string, status: StudioRunListItem["status"], threadId: string | null): StudioRunListItem => ({
  id, workflowId: "wf-a", traceId: `trace-${id}`, status, createdAt: CREATED, updatedAt: CREATED, lastCheckpointId: null, threadId, entryId: "support-agent", project: null
});
const asked = run("words_asked_aaaa1111", "succeeded", "thread-secret-1");
const blank = run("words_blank_bbbb2222", "failed", null);
const view = (id: string, input: unknown) => ({ id, workflowId: "wf-a", traceId: `t-${id}`, status: "succeeded", threadId: null, entryId: "support-agent", steps: [{ nodeId: "input", status: "succeeded", input }], output: null });
const queue = (id: string, name: string) => ({ protocol: PROTOCOL, id, name, description: null, instructions: null, feedbackKeys: null, createdAt: CREATED, actor: "local", counts: null });
let queues: ReturnType<typeof queue>[] = [];
let membership: Record<string, string[]> = {};
let failQueues = false;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  if (url.pathname === "/studio/v1/runs") return json(200, { runs: [asked, blank], total: 2, nextOffset: null });
  if (url.pathname === `/studio/v1/runs/${asked.id}`) return json(200, view(asked.id, { messages: [{ role: "user", content: "Where is my parcel?\nIt was due on Monday" }] }));
  if (url.pathname === `/studio/v1/runs/${blank.id}`) return json(200, view(blank.id, {}));
  if (url.pathname === "/studio/v1/annotation-queues") return failQueues ? json(500, { error: { code: "boom", message: "broke" } }) : json(200, { protocol: PROTOCOL, items: queues, nextCursor: null });
  const found = /^\/studio\/v1\/annotation-queues\/([^/]+)\/items$/.exec(url.pathname);
  if (found !== null) return json(200, { protocol: PROTOCOL, nextCursor: null, items: (membership[found[1]!] ?? []).map((runId, i) => ({ id: `it_${i}`, runId, status: i % 2 === 0 ? "pending" : "done", addedAt: CREATED, reviewedAt: null, reviewer: null })) });
  return json(404, { error: { code: "not_found", message: "no" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
async function mount() {
  host = new ActionHost(() => <RunsSheet close={h.close} />);
  for (let i = 0; i < 10; i++) await host.settle();
}
const markup = () => renderToStaticMarkup(host!.tree);
const visible = () => markup().replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const rowText = (index: number) => renderToStaticMarkup(controls(host!.tree, "runs-row")[index]!).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-19T10:03:00.000Z"));
  queues = []; membership = {}; failQueues = false;
});
afterEach(() => { host?.unmount(); host = undefined; vi.useRealTimers(); });

describe("Runs sheet rows in plain words", () => {
  it("shows the first line of the run's input as the main text", async () => {
    await mount();
    expect(rowText(0)).toContain("Where is my parcel?");
    expect(rowText(0)).not.toContain("It was due on Monday");
    expect(markup()).toMatch(/preset-row-name[^>]*>[^<]*Where is my parcel\?/);
  });
  it("titles a run with no text input by Run and the end of its id", async () => {
    await mount();
    expect(rowText(1)).toContain("Run bbbb2222");
  });
  it("shows agent, relative time and the status word", async () => {
    await mount();
    expect(rowText(0)).toContain("support-agent");
    expect(rowText(0)).toContain("3 min ago");
    expect(rowText(0)).toContain("Succeeded");
    expect(rowText(1)).toContain("Failed");
  });
  it("keeps the exact time in a title attribute only", async () => {
    await mount();
    expect(markup()).toMatch(/title="[^"]*2026[^"]*"/);
    expect(visible()).not.toContain("2026-11-19T");
    expect(visible()).not.toContain(".000Z");
  });
  it("shows no thread ids, raw time stamps or the word Thread in the visible text", async () => {
    await mount();
    expect(visible()).not.toContain("thread-secret-1");
    expect(visible()).not.toMatch(/No thread|Thread thread/);
  });
  it("does not use the words the product avoids", async () => {
    await mount();
    expect(rowText(0) + rowText(1)).not.toMatch(/\b(now|never|until|yet|always|hosted)\b/i);
  });
});

describe("Runs sheet queued marks", () => {
  it("marks a run that sits in a queue with In <queue name>", async () => {
    queues = [queue("q_a", "Review A")];
    membership = { q_a: [asked.id] };
    await mount();
    expect(rowText(0)).toContain("In Review A");
    expect(rowText(1)).not.toContain("In Review A");
  });
  it("says +N more when a run is in several queues", async () => {
    queues = [queue("q_a", "Review A"), queue("q_b", "Review B"), queue("q_c", "Review C")];
    membership = { q_a: [asked.id], q_b: [asked.id], q_c: [asked.id] };
    await mount();
    expect(rowText(0)).toContain("In Review A");
    expect(rowText(0)).toContain("+2 more");
    expect(rowText(1)).not.toContain("more");
  });
  it("counts runs that are done as queued too", async () => {
    queues = [queue("q_a", "Review A")];
    membership = { q_a: ["someone_else", asked.id] };
    await mount();
    expect(rowText(0)).toContain("In Review A");
  });
  it("when the queues cannot be read, drops the marks and shows a muted line", async () => {
    failQueues = true;
    await mount();
    expect(visible()).toContain("Could not check which runs are queued");
    expect(visible()).not.toMatch(/\bIn [A-Z]/);
    expect(controls(host!.tree, "runs-row")).toHaveLength(2);
  });
  it("shows no such line when the queues are read", async () => {
    queues = [queue("q_a", "Review A")];
    await mount();
    expect(visible()).not.toContain("Could not check which runs are queued");
  });
});
