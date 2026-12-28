// Open a deployment thread in this project: the real rail, the real local StudioConnection and a real second
// StudioClient for the deployment, against one stub fetch that answers both origins. The component is reached by a
// dynamic import (and through the rail), so at a tree without it each test fails by name. Unit evidence only.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioInfo, StudioThread } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { ThreadsRail, type ThreadsRailProps } from "./ThreadsRail.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => context }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ ...EMPTY_PROJECT_STORE, ready: true, setLeaving: vi.fn() }) }));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../run/shown-run.js", () => ({ useToolWaitingRuns: () => new Set<string>() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const LOCAL = "http://127.0.0.1:4190";
const DEPLOY = "https://agent.example.test";
const DEPLOY_KEY = "deploymentKeyFixture_0123456789abcdefghijkl"; // 43 characters, as a Studio key is
const SOURCE_THREAD = "thread_remote";
const LINK = `${DEPLOY}/#t=${DEPLOY_KEY}&/t/${SOURCE_THREAD}`;

const info = (name: "omega dev" | "omega serve"): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name, version: "test" },
  project: { name: "support", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 200000, outputTruncationBytes: 262144 }
});
const thread = (id: string, name: string): StudioThread => ({
  id, entryId: "support", name, metadata: {}, status: "idle", runs: [], runCount: 2,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z"
});
const checkpoint = (id: string, superstep: number): StudioCheckpoint => ({
  id, phase: "after_superstep", superstep, createdAt: "2026-11-16T00:00:00Z",
  completedNodeIds: ["answer"], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { step: id }
});
const item = (runId: string, cp: StudioCheckpoint) => ({ runId, threadId: SOURCE_THREAD, checkpoint: cp });
// Newest first, as the deployment answers: run_b (newer) then run_a, each newest checkpoint first; two pages.
const a0 = checkpoint("a0", 0), a1 = checkpoint("a1", 1), b0 = checkpoint("b0", 0), b1 = checkpoint("b1", 1), b2 = checkpoint("b2", 2);
const PAGES: Record<string, { items: unknown[]; before: string | null }> = {
  "": { items: [item("run_b", b2), item("run_b", b1), item("run_b", b0)], before: "cursor-1" },
  "cursor-1": { items: [item("run_a", a1), item("run_a", a0)], before: null }
};

type Answer = { status: number; body: unknown } | "unreachable";
let deployment: (path: string, url: URL) => Answer;
let local: (method: string, path: string, body: unknown) => Answer;
const http = vi.fn<typeof fetch>();
const json = (status: number, body: unknown) => ({ status, body });
const refusal = (status: number, code: string, message: string) => json(status, { error: { code, message } });

let context: ReturnType<typeof useConnection>;
let connection: StudioConnection;
let host: ActionHost | undefined;
const navigate = vi.fn();
const html = () => renderToStaticMarkup(host!.tree);
const calls = (origin: string) => http.mock.calls.filter(([input]) => new URL(String(input)).origin === origin);
const posts = () => calls(LOCAL).filter(([, init]) => init?.method === "POST");

async function load() {
  const mod = await import("./ImportThread.js").catch(() => undefined);
  expect(mod, "threads/ImportThread.tsx exists and exports ImportThreadAction").toBeDefined();
  expect(typeof mod!.ImportThreadAction).toBe("function");
  return mod!;
}
async function connect(name: "omega dev" | "omega serve") {
  local = (method, path) => path === "/studio/v1/info" ? json(200, info(name)) : refusal(404, "not_found", `No route ${method} ${path}`);
  expect((await connection.probe()).kind).toBe("ready");
  context = { connection, epoch: connection.epoch, gate: connection.gate };
}
async function openSheet(link = LINK, key?: string) {
  const { ImportThreadAction } = await load();
  host = new ActionHost(() => <ImportThreadAction navigate={navigate} />);
  await host.settle();
  click(host, "thread-import-open");
  // The sheet is its own chunk (ImportThreadAction.tsx): it shows once its code is in.
  await host.settle();
  change(host, "import-thread-link", link);
  if (key !== undefined) change(host, "import-thread-key", key);
  click(host, "import-thread-read");
  await flush();
}
/** Lets every pending fetch, body read and re-render finish (a real client takes more than a few microtasks). */
async function flush() { for (let i = 0; i < 8; i++) { await new Promise((done) => setTimeout(done, 0)); await host!.settle(); } }
const problem = () => controls(host!.tree, "import-thread-problem").map((control) => String(control.props.children));

beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    location: new URL(`${LOCAL}/#/e/support`), localStorage: { getItem: () => "open", setItem: vi.fn() },
    matchMedia: () => ({ matches: true })
  }));
  navigate.mockReset();
  deployment = (path, url) => {
    if (path === "/studio/v1/info") return json(200, info("omega serve"));
    if (path === `/studio/v1/threads/${SOURCE_THREAD}`) return json(200, thread(SOURCE_THREAD, "Refund question"));
    if (path === `/studio/v1/threads/${SOURCE_THREAD}/history`) {
      const page = PAGES[url.searchParams.get("before") ?? ""];
      return page === undefined ? refusal(400, "invalid_request", "bad cursor") : json(200, { order: "newest_first", ...page });
    }
    return refusal(404, "not_found", "No such thread");
  };
  http.mockReset();
  http.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const answer = url.origin === DEPLOY ? deployment(url.pathname, url)
      : url.origin === LOCAL ? local(init?.method ?? "GET", url.pathname, init?.body === undefined ? undefined : JSON.parse(String(init.body)))
      : "unreachable";
    if (answer === "unreachable") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", http);
  connection = new StudioConnection(LOCAL, "local-key-fixture");
});
afterEach(() => { connection.setLeaving(true); host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Open a deployment thread", () => {
  it("reads the deployment's whole history, posts it to POST /studio/v1/threads/import and opens the new thread", async () => {
    await connect("omega dev");
    const created = { ...thread("thread_local", "Refund question"), lastRunId: "run_local_b" };
    local = (method, path) => path === "/studio/v1/info" ? json(200, info("omega dev"))
      : method === "POST" && path === "/studio/v1/threads/import" ? json(201, created) : refusal(404, "not_found", "no");
    await openSheet();

    // The deployment was read with the link's key, paged with `before`, and nothing was posted yet.
    const read = calls(DEPLOY);
    expect(read.map(([input]) => { const url = new URL(String(input)); return `${url.pathname}${url.search}`; })).toEqual([
      "/studio/v1/info", `/studio/v1/threads/${SOURCE_THREAD}`,
      `/studio/v1/threads/${SOURCE_THREAD}/history?limit=200`, `/studio/v1/threads/${SOURCE_THREAD}/history?limit=200&before=cursor-1`
    ]);
    for (const [, init] of read) expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${DEPLOY_KEY}`);
    expect(posts()).toHaveLength(0);
    const preview = controls(host!.tree, "import-thread-preview");
    expect(preview).toHaveLength(1);
    expect(html()).toContain("Refund question");
    expect(html()).toContain("entry support");
    expect(html()).toContain("2 runs, 5 saved points");
    expect(problem()).toEqual([]);

    click(host!, "import-thread-confirm");
    await flush();
    const sent = posts();
    expect(sent).toHaveLength(1);
    expect(new URL(String(sent[0]![0])).pathname).toBe("/studio/v1/threads/import");
    expect(new Headers(sent[0]![1]?.headers).get("authorization")).toBe("Bearer local-key-fixture");
    expect(JSON.parse(String(sent[0]![1]!.body))).toEqual({
      entryId: "support", name: "Refund question", source: { url: DEPLOY, threadId: SOURCE_THREAD },
      runs: [{ runId: "run_a", checkpoints: [a0, a1] }, { runId: "run_b", checkpoints: [b0, b1, b2] }]
    });
    expect(navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_local", runId: "run_local_b", xray: 0 });
    expect(controls(host!.tree, "import-thread")).toHaveLength(0);
  });

  it("is not offered in the rail while this page can read no other server", async () => {
    await connect("omega dev");
    vi.spyOn(connection.api, "listThreads").mockResolvedValue({ threads: [], total: 0, nextOffset: null });
    const props: ThreadsRailProps = { entryId: "support", currentThreadId: undefined, currentRunId: undefined, refresh: "", stateless: false,
      navigate, onChange: vi.fn(), newConversation: false };
    host = new ActionHost(() => <ThreadsRail {...props} />);
    await host.settle();
    expect(controls(host.tree, "thread-import-open")).toHaveLength(0);
    expect(html()).not.toContain("deployment chat");
  });

  it("is hidden before the page is connected", async () => {
    const { ImportThreadAction } = await load();
    context = { connection, epoch: 0, gate: connection.gate };
    host = new ActionHost(() => <ImportThreadAction navigate={navigate} />);
    expect(controls(host.tree, "thread-import-open")).toHaveLength(0);
  });

  it("on omega serve, reads another deployment's thread and opens it in this deployment", async () => {
    await connect("omega serve");
    local = (method, path) => path === "/studio/v1/info" ? json(200, info("omega serve"))
      : method === "POST" && path === "/studio/v1/threads/import" ? json(201, { ...thread("thread_local", "Refund question"), lastRunId: "run_local_b" })
      : refusal(404, "not_found", "no");
    const { ImportThreadAction } = await load();
    host = new ActionHost(() => <ImportThreadAction navigate={navigate} />);
    await host.settle();
    expect(controls(host.tree, "thread-import-open")).toHaveLength(1);
    await openSheet();
    expect(controls(host.tree, "import-thread-confirm").map((control) => control.props.children)).toEqual(["Open in this deployment"]);
    click(host, "import-thread-confirm");
    await flush();
    const sent = posts();
    expect(sent).toHaveLength(1);
    expect(new URL(String(sent[0]![0])).pathname).toBe("/studio/v1/threads/import");
    expect(navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_local", runId: "run_local_b", xray: 0 });
  });

  it("on omega serve, refuses a link to this same deployment and asks nothing", async () => {
    await connect("omega serve");
    const before = http.mock.calls.length;
    await openSheet(`${LOCAL}/#t=${DEPLOY_KEY}&/t/${SOURCE_THREAD}`);
    const { IMPORT_SAME_SERVER } = await load() as unknown as { IMPORT_SAME_SERVER: string };
    expect(problem()).toEqual([IMPORT_SAME_SERVER]);
    expect(http.mock.calls.length).toBe(before);
    expect(controls(host!.tree, "import-thread-confirm")).toHaveLength(0);
  });
});

describe("Open a deployment thread refusals", () => {
  it.each([
    ["not a link", "a thread please"],
    ["a link to an entry, not a thread", `${DEPLOY}/#t=${DEPLOY_KEY}&/e/support`],
    ["not http", `ftp://agent.example.test/#t=${DEPLOY_KEY}&/t/${SOURCE_THREAD}`]
  ])("says plainly when the field is %s, and asks nothing", async (_, link) => {
    await connect("omega dev");
    await openSheet(link);
    const { IMPORT_BAD_LINK } = await load();
    expect(problem()).toEqual([IMPORT_BAD_LINK]);
    expect(calls(DEPLOY)).toHaveLength(0);
    expect(controls(host!.tree, "import-thread-confirm")).toHaveLength(0);
  });

  it("names --allow-origin with this page's origin when the deployment does not answer", async () => {
    await connect("omega dev");
    deployment = () => "unreachable";
    await openSheet();
    expect(problem()).toEqual([`The deployment didn't answer this page. Start it with --allow-origin ${LOCAL} and try again.`]);
    expect(posts()).toHaveLength(0);
  });

  it("refuses a link to a page that is not a deployment", async () => {
    await connect("omega dev");
    deployment = (path) => path === "/studio/v1/info" ? json(200, info("omega dev")) : refusal(404, "not_found", "no");
    await openSheet();
    const { IMPORT_NOT_DEPLOYMENT } = await load();
    expect(problem()).toEqual([IMPORT_NOT_DEPLOYMENT]);
    expect(calls(DEPLOY)).toHaveLength(1);
  });

  it("reads a link without a key, as a deployment's Studio copies it, with the key pasted in its own field", async () => {
    await connect("omega dev");
    await openSheet(`${DEPLOY}/#/t/${SOURCE_THREAD}`, ` ${DEPLOY_KEY} `);
    expect(problem()).toEqual([]);
    expect(calls(DEPLOY)).toHaveLength(4);
    for (const [, init] of calls(DEPLOY)) expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${DEPLOY_KEY}`);
    expect(controls(host!.tree, "import-thread-preview")).toHaveLength(1);
    expect(/<input[^>]*data-testid="import-thread-key"[^>]*>/.exec(html())?.[0], "the key is masked until Show").toContain(`type="password"`);
    // A key the browser saved for this Studio's own key field is never offered here, where it would go to the link's server.
    expect((controls(host!.tree, "import-thread-key")[0]!.props as Record<string, unknown>).autoComplete).toBe("new-password");
  });

  it("asks for the thread's page link and the deployment's key separately, not for a link that carries the key", async () => {
    const { IMPORT_BAD_LINK, IMPORT_KEY_REFUSED } = await load();
    expect(IMPORT_BAD_LINK).toContain("https://…/#/t/<chat id>");
    expect(IMPORT_BAD_LINK).not.toContain("#t=");
    expect(IMPORT_KEY_REFUSED).toContain("key field");
    expect(IMPORT_KEY_REFUSED).not.toMatch(/link's key|with its key/);
  });

  it("says the deployment refused the key", async () => {
    await connect("omega dev");
    deployment = () => refusal(401, "unauthorized", "No valid token");
    await openSheet();
    const { IMPORT_KEY_REFUSED } = await load();
    expect(problem()).toEqual([IMPORT_KEY_REFUSED]);
  });

  it("refuses a history too large to import before posting anything", async () => {
    await connect("omega dev");
    const many = Array.from({ length: 1001 }, (_, i) => item(`run_${Math.floor(i / 10)}`, checkpoint(`c${i}`, i % 10)));
    const base = deployment;
    deployment = (path, url) => path.endsWith("/history") ? json(200, { order: "newest_first", items: many, before: null }) : base(path, url);
    await openSheet();
    const { IMPORT_TOO_LARGE } = await load();
    expect(problem()).toEqual([IMPORT_TOO_LARGE]);
    expect(controls(host!.tree, "import-thread-confirm")).toHaveLength(0);
    expect(posts()).toHaveLength(0);
  });

  it("keeps each run's checkpoint once when a fork's inherited checkpoints make a page start again", async () => {
    await connect("omega dev");
    let posted: unknown;
    local = (method, path, body) => path === "/studio/v1/info" ? json(200, info("omega dev"))
      : method === "POST" && path === "/studio/v1/threads/import" ? (posted = body, json(201, thread("thread_local", "Refund question"))) : refusal(404, "not_found", "no");
    const base = deployment;
    // The second page starts again inside the first (the cursor id is also a fork's inherited checkpoint).
    const pages: Record<string, { items: unknown[]; before: string | null }> = {
      "": { items: [item("run_b", b1), item("run_b", b0), item("run_a", a1)], before: "a1" },
      "a1": { items: [item("run_b", b0), item("run_a", a1), item("run_a", a0)], before: null }
    };
    deployment = (path, url) => path.endsWith("/history") ? json(200, { order: "newest_first", ...pages[url.searchParams.get("before") ?? ""]! }) : base(path, url);
    await openSheet();
    expect(html()).toContain("2 runs, 4 saved points");
    click(host!, "import-thread-confirm");
    await flush();
    expect((posted as { runs: unknown }).runs).toEqual([{ runId: "run_a", checkpoints: [a0, a1] }, { runId: "run_b", checkpoints: [b0, b1] }]);
  });

  it("refuses history pages that repeat instead of importing part of the thread", async () => {
    await connect("omega dev");
    const base = deployment;
    deployment = (path, url) => path.endsWith("/history")
      ? json(200, { order: "newest_first", items: [item("run_a", url.searchParams.has("before") ? a0 : a1)], before: "loop" }) : base(path, url);
    await openSheet();
    const { IMPORT_PAGES_REPEAT } = await load();
    expect(problem()).toEqual([IMPORT_PAGES_REPEAT]);
    expect(controls(host!.tree, "import-thread-confirm")).toHaveLength(0);
  });

  it("ignores edits to the link while the import is posting, and still opens the new thread", async () => {
    await connect("omega dev");
    let answer!: (value: Answer) => void;
    const pending = new Promise<Answer>((done) => { answer = done; });
    local = (method, path) => path === "/studio/v1/info" ? json(200, info("omega dev"))
      : method === "POST" && path === "/studio/v1/threads/import" ? (pending as unknown as Answer) : refusal(404, "not_found", "no");
    http.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      let got = url.origin === DEPLOY ? deployment(url.pathname, url) : local(init?.method ?? "GET", url.pathname, undefined);
      if (got instanceof Promise) got = await got;
      if (got === "unreachable") throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify(got.body), { status: got.status, headers: { "content-type": "application/json" } });
    });
    await openSheet();
    click(host!, "import-thread-confirm");
    await flush();
    change(host!, "import-thread-link", `${LINK}x`);
    answer(json(201, thread("thread_local", "Refund question")));
    await flush();
    expect(navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_local", runId: undefined, xray: 0 });
  });

  it("says this project's refusal in its own words (an entry missing here) and stays on the page", async () => {
    await connect("omega dev");
    const missing = 'This project has no entry named "support". Open the thread in the project it was deployed from.';
    local = (method, path) => path === "/studio/v1/info" ? json(200, info("omega dev"))
      : method === "POST" && path === "/studio/v1/threads/import" ? refusal(404, "entry_not_found", missing) : refusal(404, "not_found", "no");
    await openSheet();
    click(host!, "import-thread-confirm");
    await flush();
    expect(posts()).toHaveLength(1);
    expect(problem()).toEqual([missing]);
    expect(navigate).not.toHaveBeenCalled();
    expect(controls(host!.tree, "import-thread")).toHaveLength(1);
  });
});
