// The conversation list's words: search says what it searches and clears, an empty result names the search, a rename and a
// delete say what happened. Deterministic component interactions: real rail and list hook, local dependencies mocked; not browser evidence.
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioInfo, type StudioThread, type StudioThreadList } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
import { ActionHost, change, click, controls, deferred } from "../presets/actions.test-helpers.js";
import type { RailThread } from "./shown-thread.js";
import { ThreadsRail, type ThreadsRailProps } from "./ThreadsRail.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => context }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ ...EMPTY_PROJECT_STORE, ready: true, setLeaving: vi.fn() }) }));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../run/shown-run.js", () => ({ useToolWaitingRuns: () => new Set<string>() }));
vi.mock("./ThreadRow.js", () => ({
  ThreadRow: ({ shown, rename, askDelete, copy }: { shown: RailThread; rename: (thread: StudioThread, name: string) => void; askDelete: (thread: StudioThread) => void; copy: (thread: StudioThread) => void }) => (
    <li>{shown.thread.name}
      <button data-testid="do-rename" onClick={() => rename(shown.thread, "Billing")} />
      <button data-testid={`do-rename-${shown.thread.id}`} onClick={() => rename(shown.thread, "Billing")} />
      <button data-testid="do-copy" onClick={() => copy(shown.thread)} />
      <button data-testid="do-delete" onClick={() => askDelete(shown.thread)} />
    </li>)
}));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "paging", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const thread = (number: number): StudioThread => ({
  id: `thread_${number}`, name: `Conversation ${number}`, entryId: "support", metadata: {}, status: "idle",
  runs: [], runCount: 0, lastRunId: null, lastRunStatus: null,
  createdAt: "2020-01-01T00:00:00Z", updatedAt: "2020-01-01T00:00:00Z"
});
const first: StudioThreadList = { threads: Array.from({ length: 100 }, (_, i) => thread(i + 1)), total: 101, nextOffset: 100 };
const last: StudioThreadList = { threads: [thread(101)], total: 101, nextOffset: null };
let context: ReturnType<typeof useConnection>;
let props: ThreadsRailProps;
let host: ActionHost | undefined;
const spyList = (connection: StudioConnection) => vi.spyOn(connection.api, "listThreads").mockResolvedValue(first);
let list: ReturnType<typeof spyList>;
const html = () => renderToStaticMarkup(host!.tree);
const enabled = (id: string) => controls(host!.tree, id).some((control) => control.props.disabled !== true);
const next = () => click(host!, "thread-next-page");
const previous = () => click(host!, "thread-previous-page");
async function settle() { await vi.advanceTimersByTimeAsync(200); await host!.settle(); }
async function mount() { host = new ActionHost(() => <ThreadsRail {...props} />); await settle(); }
async function older() { list.mockResolvedValueOnce(last); next(); await settle(); }

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: { getItem: () => "open", setItem: vi.fn() } }));
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  context = { connection, epoch: 1, gate: { kind: "ready", info } };
  list = spyList(connection);
  props = { entryId: "support", currentThreadId: undefined, currentRunId: undefined, refresh: "", stateless: false,
    navigate: vi.fn(), onChange: vi.fn(), newConversation: false };
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });


describe("conversation list words", () => {
  it("the search field says it searches titles only, and has a Clear control once it holds text", async () => {
    await mount();
    expect(html()).toContain("Searches titles only");
    expect(controls(host!.tree, "thread-search-clear")).toHaveLength(0);
    change(host!, "thread-search", "invoice"); await settle();
    expect(controls(host!.tree, "thread-search-clear")).toHaveLength(1);
    click(host!, "thread-search-clear"); await settle();
    expect(controls(host!.tree, "thread-search-clear")).toHaveLength(0);
    expect(list).toHaveBeenLastCalledWith(expect.not.objectContaining({ search: expect.anything() }));
  });

  it("an empty search result names the search, offers Clear search, and never speaks of pages or the server", async () => {
    await mount();
    list.mockResolvedValue({ threads: [], total: 0, nextOffset: null });
    change(host!, "thread-search", "invoice"); await settle();
    expect(html()).toContain("No chats match “invoice”.");
    expect(html()).not.toContain("shown on this page");
    expect(html()).not.toContain("on server");
    expect(html()).toContain("Clear search");
    list.mockResolvedValue(first);
    click(host!, "rail-empty-clear"); await settle();
    expect(html()).not.toContain("No chats match");
  });

  it("the filter's fields stack in the narrow rail: no 64 px label column, and the key and value inputs may shrink", () => {
    const css = readFileSync(new URL("./threads.css", import.meta.url), "utf8");
    expect(css).not.toMatch(/\.rail-filter \{[^}]*grid-template-columns: 64px/);
    expect(css).toMatch(/\.rail-filter \{[^}]*flex-direction: column/);
    expect(css).toMatch(/\.rail-metadata-filter \{[^}]*minmax\(0, 1fr\)/);
  });

  it("a rename says what the conversation is called now", async () => {
    list.mockResolvedValue({ threads: [thread(1)], total: 1, nextOffset: null });
    vi.spyOn(context.connection.api, "updateThread").mockResolvedValue(thread(1));
    await mount();
    click(host!, "do-rename"); await settle();
    expect(html()).toContain("Renamed to “Billing”.");
    expect(html()).toContain('data-testid="rail-notice"');
  });

  it("a delete asks by name without doubled punctuation, and afterwards names what was deleted", async () => {
    const asked = { ...thread(1), name: "Where is my order A-1002?" };
    list.mockResolvedValue({ threads: [asked], total: 1, nextOffset: null });
    vi.stubGlobal("document", { activeElement: null });
    const deleteThread = vi.spyOn(context.connection.api, "deleteThread").mockResolvedValue(undefined as never);
    await mount();
    click(host!, "do-delete"); await settle();
    expect(html()).toContain("Delete “Where is my order A-1002?”?");
    expect(html()).not.toContain("A-1002??");
    click(host!, "confirm-delete"); await settle();
    expect(deleteThread).toHaveBeenCalled();
    expect(html()).toContain("Deleted “Where is my order A-1002?”.");
  });

  it("inside an open conversation, a search that matches nothing says so in the side list and offers Clear search", async () => {
    props = { ...props, currentThreadId: "thread_1", currentRunId: "run_1" };
    list.mockResolvedValue({ threads: [thread(1)], total: 1, nextOffset: null });
    await mount();
    list.mockResolvedValue({ threads: [], total: 0, nextOffset: null });
    change(host!, "thread-search", "zzz"); await settle();
    expect(html()).toContain("No chats match “zzz”.");
    expect(controls(host!.tree, "rail-empty-clear")).toHaveLength(1);
  });

  it("filters in use show as chips above the list, and a chip's × takes that filter off", async () => {
    await mount();
    click(host!, "thread-filter-toggle");
    change(host!, "thread-status-filter", "busy"); await settle();
    expect(html()).toContain('data-testid="thread-filter-chips"');
    expect(html()).toContain("Status: Running");
    change(host!, "thread-recency-filter", "day"); await settle();
    expect(html()).toContain("Changed: Last 24 hours");
    click(host!, "thread-chip-remove-status"); await settle();
    expect(html()).not.toContain("Status: Running");
    expect(html()).toContain("Changed: Last 24 hours");
    expect(list).toHaveBeenLastCalledWith(expect.not.objectContaining({ status: expect.anything() }));
  });

  it("an empty result under a filter names it and offers Clear filters; with a search too, Clear search, Clear filters and Clear all", async () => {
    await mount();
    list.mockResolvedValue({ threads: [], total: 0, nextOffset: null });
    click(host!, "thread-filter-toggle");
    change(host!, "thread-status-filter", "error"); await settle();
    expect(html()).toContain("No chats match the filters in use: Status: Failed.");
    expect(controls(host!.tree, "rail-empty-clear").map((button) => button.props.children)).toEqual(["Clear filters"]);
    change(host!, "thread-search", "zzz"); await settle();
    expect(html()).toContain("No chats match “zzz” with the filters in use: Status: Failed.");
    expect(controls(host!.tree, "rail-empty-clear").map((button) => button.props.children)).toEqual(["Clear search"]);
    expect(controls(host!.tree, "rail-empty-clear-filters")).toHaveLength(1);
    expect(controls(host!.tree, "rail-empty-clear-all")).toHaveLength(1);
    list.mockResolvedValue({ threads: [thread(1)], total: 1, nextOffset: null });
    click(host!, "rail-empty-clear-all"); await settle();
    expect(list).toHaveBeenLastCalledWith(expect.not.objectContaining({ status: expect.anything(), search: expect.anything() }));
  });

  it("no chips when no filter is on", async () => {
    await mount();
    expect(html()).not.toContain("thread-filter-chips");
  });

  it("the rename box takes the name button's place and size, and shows its whole text", () => {
    const css = readFileSync(new URL("./threads.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.thread-name \{[^}]*min-height: 36px/);
    expect(css).toMatch(/\.thread-rename \{[^}]*min-height: 36px[^}]*box-sizing: border-box[^}]*font: inherit/);
    expect(css).toMatch(/\.thread-rename \{[^}]*align-self: stretch/);
  });

  it("the open filter panel scrolls inside the list, so the results stay in view", () => {
    const css = readFileSync(new URL("./threads.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.rail-filter-fields \{[^}]*max-height: \d+vh[^}]*overflow-y: auto/);
  });

  it("on a phone the header fits: the waiting pill is its count with its words as its label, and a conversations button is there", () => {
    const css = readFileSync(new URL("../interrupts/interrupts.css", import.meta.url), "utf8");
    expect(css).toMatch(/max-width: 599px\) \{[\s\S]*\.waiting-more \{ display: none; \}/);
    const entry = readFileSync(new URL("../app/EntryView.tsx", import.meta.url), "utf8");
    expect(entry).toMatch(/data-testid="header-conversations"[\s\S]{0,200}requestRailOpen/);
  });

  it("a rename does not make its row jump: the server lists the renamed conversation first, the list keeps its order", async () => {
    list.mockResolvedValue({ threads: [thread(1), thread(2), thread(3)], total: 3, nextOffset: null });
    vi.spyOn(context.connection.api, "updateThread").mockResolvedValue(thread(3));
    await mount();
    const order = () => [...html().matchAll(/<li>Conversation (\d+)/g)].map((match) => match[1]);
    expect(order()).toEqual(["1", "2", "3"]);
    list.mockResolvedValue({ threads: [thread(3), thread(1), thread(2)], total: 3, nextOffset: null });
    click(host!, "do-rename-thread_3"); await settle();
    await settle(); await settle();
    expect(order()).toEqual(["1", "2", "3"]);
  });
});

describe("a copy that is refused", () => {
  it("speaks of copying, and is not said again in the delete dialog of another chat", async () => {
    list.mockResolvedValue({ threads: [thread(1), thread(2)], total: 2, nextOffset: null });
    vi.spyOn(context.connection.api, "copyThread").mockRejectedValue(new StudioClientError(409, "thread_busy", "busy"));
    vi.stubGlobal("document", { activeElement: null });
    await mount();
    controls(host!.tree, "do-copy")[0]!.props.onClick!(); await settle();
    expect(html()).toContain("This chat can&#x27;t be copied while a turn runs or waits for you. Answer it or stop it, then copy the chat.");
    expect(html()).not.toMatch(/delete the thread|Something went wrong/);
    controls(host!.tree, "do-delete")[1]!.props.onClick!(); await settle();
    expect(html()).toContain('data-testid="delete-thread"');
    expect(html()).not.toContain('data-testid="delete-thread-problem"');
  });
});

describe("an empty list in Chat", () => {
  it("is hidden for a new agent only: what a search or a filter emptied says so", async () => {
    const css = readFileSync(new URL("../chat/chat.css", import.meta.url), "utf8");
    expect(css).toContain('.chat-workspace [data-testid="rail-empty"]:not([data-filtered])');
    expect(css).not.toMatch(/\[data-testid="rail-empty"\][,\s{]/);
    list.mockResolvedValue({ threads: [], total: 0, nextOffset: null });
    await mount();
    expect(html()).toMatch(/data-testid="rail-empty">/);
    change(host!, "thread-search", "R-2002"); await settle();
    expect(html()).toMatch(/data-testid="rail-empty" data-filtered="true">/);
  });
});
