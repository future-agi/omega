// Save a chat as a file and open one: the real rail, the real row, the real sheet and the real StudioConnection against one stub
// fetch that records every request. Unit evidence only; two real servers are in e2e/chat-file.spec.ts.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioInfo, StudioThread } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { CHAT_FILE_NEWER, CHAT_FILE_NOT_ONE, CHAT_FILE_OPEN_TURN, CHAT_FILE_TOO_LARGE, chatFileText } from "./chat-file.js";
import { IMPORT_HOW, ImportThreadAction } from "./ImportThread.js";
import { ThreadsRail, type ThreadsRailProps } from "./ThreadsRail.js";

const h = vi.hoisted(() => ({ download: vi.fn() }));
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => context }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ ...EMPTY_PROJECT_STORE, ready: true, setLeaving: vi.fn() }) }));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: [{ id: "support", kind: "agent" }] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../run/shown-run.js", () => ({ useToolWaitingRuns: () => new Set<string>() }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));
vi.mock("../story/turn-actions.js", async (original) => ({ ...(await original<typeof import("../story/turn-actions.js")>()), downloadText: h.download }));

const LOCAL = "http://127.0.0.1:4190";
const KEY = "local-key-fixture";
const AT = "2026-11-16T00:00:00Z";
const info = (name: "omega dev" | "omega serve"): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name, version: "version-only-fixture" },
  project: { name: "project-only-fixture", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 200000, outputTruncationBytes: 262144 }
});
const run = (id: string, status = "succeeded") => ({ id, status, createdAt: AT, updatedAt: AT, toolCallWaiting: false });
const thread = (id: string, name: string, runs: unknown[] = []): StudioThread => ({
  id, entryId: "support", name, metadata: { team: "metadata-only-fixture" }, status: "idle", runs, runCount: runs.length,
  lastRunId: null, lastRunStatus: null, createdAt: AT, updatedAt: AT
}) as unknown as StudioThread;
const checkpoint = (id: string): StudioCheckpoint => ({
  id, phase: "after_superstep", superstep: 0, createdAt: AT, completedNodeIds: ["answer"], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: { step: id }
});
const CHAT = {
  entryId: "support", name: "Refund question", source: { url: "http://127.0.0.1:4999", threadId: "thread_there" },
  runs: [{ runId: "run_a", checkpoints: [checkpoint("a0"), checkpoint("a1")] }, { runId: "run_b", checkpoints: [checkpoint("b0")] }]
};

type Answer = { status: number; body: unknown };
const json = (status: number, body: unknown): Answer => ({ status, body });
const refusal = (status: number, code: string, message: string) => json(status, { error: { code, message } });
let answers: (method: string, path: string) => Answer | Promise<Answer> | undefined;
let server: "omega dev" | "omega serve";
let context: ReturnType<typeof useConnection>;
let connection: StudioConnection;
let host: ActionHost | undefined;
const http = vi.fn<typeof fetch>();
const navigate = vi.fn();
const html = () => renderToStaticMarkup(host!.tree);
const sent = (method: string) => http.mock.calls.filter(([, init]) => (init?.method ?? "GET") === method).map(([input, init]) => ({ url: new URL(String(input)), init }));
const said = (id: string) => controls(host!.tree, id).map((control) => String(control.props.children));
/** Lets every pending fetch, body read and re-render finish (a real client takes more than a few microtasks). */
async function flush() { for (let i = 0; i < 8; i++) { await new Promise((done) => setTimeout(done, 0)); await host!.settle(); } }

async function connect(name: "omega dev" | "omega serve" = "omega dev") {
  server = name;
  expect((await connection.probe()).kind).toBe("ready");
  context = { connection, epoch: connection.epoch, gate: connection.gate };
}
async function openSheet() {
  host = new ActionHost(() => <ImportThreadAction navigate={navigate} />);
  await host.settle();
  click(host, "thread-import-open");
  // The sheet is its own chunk (ImportThreadAction.tsx): it shows once its code is in.
  await host.settle();
}
async function choose(text: string | undefined) {
  const files = text === undefined ? [] : [{ size: text.length, text: async () => text }];
  const field = controls(host!.tree, "import-thread-file")[0]!.props as unknown as { onChange(event: unknown): void };
  field.onChange({ target: { files } });
  await flush();
}
async function rail(...threads: StudioThread[]) {
  vi.spyOn(connection.api, "listThreads").mockResolvedValue({ threads, total: threads.length, nextOffset: null } as never);
  vi.spyOn(connection.api, "countThreads").mockResolvedValue({ count: threads.length } as never);
  const props: ThreadsRailProps = { entryId: "support", currentThreadId: undefined, currentRunId: undefined, refresh: "", stateless: false,
    navigate, onChange: vi.fn(), newConversation: false };
  host = new ActionHost(() => <ThreadsRail {...props} />);
  await flush();
}

beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    location: new URL(`${LOCAL}/#t=${KEY}&/e/support`), localStorage: { getItem: () => "open", setItem: vi.fn() }, matchMedia: () => ({ matches: true })
  }));
  vi.stubGlobal("document", new EventTarget());
  navigate.mockReset(); h.download.mockReset(); http.mockReset();
  answers = () => undefined;
  http.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== LOCAL) throw new TypeError("Failed to fetch");
    const answer = url.pathname === "/studio/v1/info" ? json(200, info(server))
      : (await answers(init?.method ?? "GET", `${url.pathname}${url.search}`)) ?? refusal(404, "not_found", "No such thing");
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", http);
  connection = new StudioConnection(LOCAL, KEY);
});
afterEach(() => {
  expect(http.mock.calls.filter(([input]) => new URL(String(input)).origin !== LOCAL), "requests to another server").toEqual([]);
  connection.setLeaving(true); host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("Save as a file", () => {
  const history = (path: string) => path.startsWith("/studio/v1/threads/thread_1/history") ? json(200, {
    order: "newest_first", before: null, items: ["b0", "a1", "a0"].map((id) => ({ runId: `run_${id[0]}`, threadId: "thread_1", checkpoint: checkpoint(id) }))
  }) : undefined;

  it("writes the chat's own history and says what to do with the file in the other Studio", async () => {
    await connect();
    answers = (_, path) => history(path);
    await rail(thread("thread_1", "Refund question", [run("run_a"), run("run_b")]));
    click(host!, "thread-menu");
    click(host!, "thread-save-file");
    await flush();
    expect(h.download).toHaveBeenCalledTimes(1);
    const [name, text] = h.download.mock.calls[0] as [string, string];
    expect(name).toBe("refund-question.chat.json");
    expect(JSON.parse(text)).toEqual({ format: "omega-studio-chat", version: 1, chat: {
      entryId: "support", name: "Refund question", source: { url: LOCAL, threadId: "thread_1" },
      runs: [{ runId: "run_a", checkpoints: [checkpoint("a0"), checkpoint("a1")] }, { runId: "run_b", checkpoints: [checkpoint("b0")] }]
    } });
    // The page's key, the chat's metadata and what the server says of itself stay here.
    expect(text).not.toMatch(/fixture/);
    expect(said("rail-notice")).toEqual(["Saved as refund-question.chat.json. In the other Studio, choose “Open a saved chat…” under its chats."]);
    expect(sent("POST")).toEqual([]);
  });

  it("is off while a turn has not ended, and saves nothing", async () => {
    await connect();
    await rail(thread("thread_1", "Refund question", [run("run_a"), run("run_b", "waiting")]));
    click(host!, "thread-menu");
    expect(html()).toContain(CHAT_FILE_OPEN_TURN);
    click(host!, "thread-save-file");
    await flush();
    expect(h.download).not.toHaveBeenCalled();
  });

  it("says in plain words when the chat is too large, and what the server refused", async () => {
    await connect();
    answers = (_, path) => path.includes("/history") ? json(200, { order: "newest_first", before: null, items: Array.from({ length: 101 }, (_unused, index) => (
      { runId: `run_${index}`, threadId: "thread_1", checkpoint: checkpoint(`c${index}`) })) }) : undefined;
    await rail(thread("thread_1", "Refund question", [run("run_a")]));
    click(host!, "thread-menu");
    click(host!, "thread-save-file");
    await flush();
    expect(html()).toContain(CHAT_FILE_TOO_LARGE);
    expect(html()).not.toContain("Something went wrong");
    answers = (_, path) => path.includes("/history") ? refusal(500, "internal", "The store is not reachable.") : undefined;
    click(host!, "thread-menu");
    click(host!, "thread-save-file");
    await flush();
    expect(html()).toContain("Something went wrong: The store is not reachable.");
    expect(h.download).not.toHaveBeenCalled();
  });
});

describe("Open a saved chat", () => {
  it("is offered in the rail of a connected page and not before", async () => {
    context = { connection, epoch: 0, gate: connection.gate };
    host = new ActionHost(() => <ImportThreadAction navigate={navigate} />);
    expect(controls(host.tree, "thread-import-open")).toHaveLength(0);
    host.unmount();
    await connect();
    await rail();
    expect(controls(host!.tree, "thread-import-open").map((control) => control.props.children)).toEqual(["Open a saved chat…"]);
  });

  it.each([["omega dev", "Open in this project"], ["omega serve", "Open in this deployment"]] as const)(
    "on %s, shows what the file holds, sends it on the button only and opens the copy on its Graph", async (name, label) => {
      await connect(name);
      answers = (method, path) => method === "POST" && path === "/studio/v1/threads/import"
        ? json(201, { ...thread("thread_here", "Refund question"), lastRunId: "run_here_b" }) : undefined;
      await openSheet();
      expect(html().replace(/&#x27;/g, "'")).toContain(IMPORT_HOW);
      expect(html()).not.toMatch(/type="(text|password)"/);
      expect(controls(host!.tree, "import-thread-confirm")).toHaveLength(0);
      await choose(chatFileText(CHAT));
      expect(html().replace(/<!-- -->/g, "")).toContain("Refund question · support · 2 turns<");
      expect(sent("POST")).toEqual([]);
      expect(controls(host!.tree, "import-thread-confirm").map((control) => control.props.children)).toEqual([label]);
      click(host!, "import-thread-confirm");
      await flush();
      const posts = sent("POST");
      expect(posts).toHaveLength(1);
      expect(JSON.parse(String(posts[0]!.init!.body))).toEqual(CHAT);
      expect(new Headers(posts[0]!.init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
      expect(navigate.mock.calls).toEqual([[{ kind: "thread", threadId: "thread_here", runId: "run_here_b", view: "graph", xray: 0 }]]);
      expect(controls(host!.tree, "import-thread")).toHaveLength(0);
    });

  it("opens a chat that ends with a turn of Chat in Chat", async () => {
    await connect();
    answers = (method, path) => method === "POST" && path === "/studio/v1/threads/import"
      ? json(201, { ...thread("thread_here", "Refund question"), lastRunId: "run_here_b" }) : undefined;
    await openSheet();
    const input = { message: "And order 8?", history: [], chat: { turn: "t2", after: null } };
    const last = CHAT.runs.at(-1)!, point = last.checkpoints.at(-1)!;
    await choose(chatFileText({ ...CHAT, runs: [...CHAT.runs.slice(0, -1), { ...last, checkpoints: [...last.checkpoints.slice(0, -1), { ...point, state: { ...(point.state as object), input } }] }] }));
    click(host!, "import-thread-confirm");
    await flush();
    expect(navigate.mock.calls).toEqual([[{ kind: "thread", threadId: "thread_here", runId: "run_here_b", xray: 0 }]]);
  });

  it("refuses a file in one line and offers no button, until another file is chosen", async () => {
    await connect();
    await openSheet();
    await choose("not a chat");
    expect(said("import-thread-problem")).toEqual([CHAT_FILE_NOT_ONE]);
    await choose(chatFileText(CHAT).replace('"version":1', '"version":2'));
    expect(said("import-thread-problem")).toEqual([CHAT_FILE_NEWER]);
    expect(controls(host!.tree, "import-thread-confirm")).toHaveLength(0);
    await choose(chatFileText(CHAT));
    expect(said("import-thread-problem")).toEqual([]);
    expect(controls(host!.tree, "import-thread-confirm")).toHaveLength(1);
    await choose(undefined);
    expect(controls(host!.tree, "import-thread-confirm")).toHaveLength(0);
    expect(sent("POST")).toEqual([]);
  });

  it("names the agent this project does not have, says any other refusal as the server does, and stays", async () => {
    await connect();
    await openSheet();
    await choose(chatFileText(CHAT));
    answers = (method) => method === "POST" ? refusal(404, "entry_not_found", 'This project has no entry named "support".') : undefined;
    click(host!, "import-thread-confirm");
    await flush();
    expect(said("import-thread-problem")).toEqual(["This project has no agent named “support”, which the chat belongs to. Open the file in a Studio on the same project."]);
    answers = (method) => method === "POST" ? refusal(409, "checkpoint_not_forkable", "This agent keeps its threads in its own process, so they can't be imported.") : undefined;
    click(host!, "import-thread-confirm");
    await flush();
    expect(said("import-thread-problem")).toEqual(["This agent keeps its threads in its own process, so they can't be imported."]);
    expect(navigate).not.toHaveBeenCalled();
  });

  it("opens nothing when the sheet was closed before the answer came", async () => {
    await connect();
    let answer!: (value: Answer) => void;
    answers = (method) => method === "POST" ? new Promise<Answer>((done) => { answer = done; }) : undefined;
    await openSheet();
    await choose(chatFileText(CHAT));
    click(host!, "import-thread-confirm");
    await flush();
    expect(controls(host!.tree, "import-thread-confirm")).toHaveLength(0);
    expect((controls(host!.tree, "import-thread-file")[0]!.props as { disabled?: boolean }).disabled).toBe(true);
    click(host!, "import-thread-cancel");
    answer(json(201, thread("thread_here", "Refund question")));
    await flush();
    expect(navigate).not.toHaveBeenCalled();
  });
});
