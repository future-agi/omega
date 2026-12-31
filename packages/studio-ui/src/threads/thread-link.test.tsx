// RED-first: exercise the existing row, so the base fails on its missing action, not a new import.
// Real callbacks and effects in the Node-only host; this is not browser acceptance evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioThread } from "@omega/studio-protocol/client";
import { ActionHost, click, controls, deferred } from "../presets/actions.test-helpers.js";
import { parseRoute } from "../router/routes.js";
import { railThread } from "./shown-thread.js";
import { ThreadRow, type ThreadRowProps } from "./ThreadRow.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const BASE = "https://studio.example.test/workspaces/support/studio/";
const THREAD_ID = "conversation / café?&#";
const source = (base: string) => `${base}?token=query-only-fixture&key=key-only-fixture#t=fragment-only-fixture&/e/old?run=old-run&view=graph&token=route-only-fixture`;
const thread = (id = THREAD_ID): StudioThread => ({
  id, entryId: "support", name: "Support conversation", metadata: {}, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z"
});
const writeText = vi.fn<(text: string) => Promise<void>>();
const openThread = vi.fn(), openRun = vi.fn(), rename = vi.fn(), askDelete = vi.fn(), copy = vi.fn();
let host: ActionHost | undefined;
let props: ThreadRowProps;
const mount = () => { host = new ActionHost(() => <ThreadRow {...props} />); return host; };
const html = () => renderToStaticMarkup(host!.tree);
const chooseCopy = () => { click(host!, "thread-menu"); click(host!, "thread-copy-link"); };
const copiedLink = () => new URL(writeText.mock.calls.at(-1)![0]);
function expectThreadLink(link: URL, base = BASE, id = THREAD_ID) {
  const studio = new URL(base);
  expect(`${link.origin}${link.pathname}`).toBe(`${studio.origin}${studio.pathname}`);
  expect(link.username).toBe("");
  expect(link.password).toBe("");
  expect(link.search).toBe("");
  expect(link.href).not.toMatch(/token=|key=|t=|fixture|old-run/);
  expect(parseRoute(link.hash)).toEqual({
    kind: "thread", threadId: id, runId: undefined, xray: 0, step: undefined, nodeId: undefined, focusId: undefined, tab: undefined
  });
  // A conversation link must not force the step inspector's graph view.
  expect(link.hash).not.toContain("view=");
}

beforeEach(() => {
  vi.clearAllMocks();
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { location: new URL(source(BASE)) });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  props = {
    shown: railThread(thread(), new Set<string>()), current: false, currentRunId: undefined, showEntry: false,
    openThread, openRun, rename, askDelete, copy, saveMetadata: () => Promise.resolve()
  };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Copy link to this thread", () => {
  it("offers a separate copy-link action alongside Rename, Copy and Delete", () => {
    mount();
    expect(html()).not.toContain("Copy link to this thread");
    click(host!, "thread-menu");
    expect(html()).toContain("Copy link to this chat");
    for (const id of ["thread-rename", "thread-copy", "thread-delete", "thread-copy-link"]) {
      expect(controls(host!.tree, id)).toHaveLength(1);
    }
    expect(html()).not.toContain("fixture");
  });

  it.each([
    "http://localhost:4321/",
    BASE,
    "https://viewer:credential-fixture@remote.example.test:9443/a%20workspace/studio"
  ])("copies a token-free absolute link that round-trips to the thread from %s", async (base) => {
    vi.stubGlobal("window", { location: new URL(source(base)) });
    mount(); chooseCopy(); await host!.settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    expectThreadLink(copiedLink(), base);
    expect(html()).toContain("Link copied");
    expect(html()).not.toContain('role="menu"');
    for (const action of [openThread, openRun, rename, askDelete, copy]) expect(action).not.toHaveBeenCalled();
  });

  it("keeps linking available when copying the conversation itself is unavailable", async () => {
    props = { ...props, shown: railThread({ ...thread(), entryId: null }, new Set<string>()), copyUnavailable: "Entry details are unavailable; copying is disabled" };
    mount(); chooseCopy(); await host!.settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    expectThreadLink(copiedLink());
    expect(copy).not.toHaveBeenCalled();
  });

  it.each(["missing", "denied", "throws"] as const)("offers the token-free read-only fallback when clipboard access is %s", async (failure) => {
    if (failure === "missing") vi.stubGlobal("navigator", {});
    else if (failure === "denied") writeText.mockRejectedValue(new Error("Not allowed"));
    else writeText.mockImplementation(() => { throw new Error("Not available"); });
    mount(); chooseCopy(); await host!.settle();
    const fields = controls(host!.tree, "thread-link-fallback");
    expect(fields).toHaveLength(1);
    expectThreadLink(new URL(String(fields[0]!.props.value)));
    expect(html()).toMatch(/<input[^>]*readonly=""/);
    expect(html()).toContain('aria-label="Link to this chat"');
    expect(html()).toContain("Copy link by hand");
    expect(html()).toContain('role="status"');
    expect(html()).not.toContain("Link copied");
    expect(html()).not.toContain('role="menu"');
  });

  it("confirms Link copied only after the clipboard write succeeds", async () => {
    const pending = deferred<void>(); writeText.mockReturnValueOnce(pending.promise);
    mount(); chooseCopy();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(html()).not.toContain("Link copied");
    pending.resolve(); await host!.settle();
    expect(html().match(/Link copied/g)).toHaveLength(1);
    expect(html()).toContain('role="status"');
    expect(controls(host!.tree, "thread-link-fallback")).toHaveLength(0);
  });

  it("does not show a previous thread's delayed clipboard failure on a different row", async () => {
    const pending = deferred<void>(); writeText.mockReturnValueOnce(pending.promise);
    mount(); chooseCopy();
    props = { ...props, shown: railThread(thread("next-thread"), new Set<string>()) }; host!.render();
    pending.reject(new Error("Not allowed")); await host!.settle();
    expect(controls(host!.tree, "thread-link-fallback")).toHaveLength(0);
    expect(html()).not.toContain("Link copied");
    chooseCopy(); await host!.settle();
    expectThreadLink(copiedLink(), BASE, "next-thread");
  });

  it("copies the row's thread rather than the current page or selected run", async () => {
    props = { ...props, currentRunId: "selected-run", shown: railThread(thread("another-thread"), new Set<string>()) };
    mount(); chooseCopy(); await host!.settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    expectThreadLink(copiedLink(), BASE, "another-thread");
  });

  it("clears the manual fallback when reopening the menu and allows a successful retry", async () => {
    writeText.mockRejectedValueOnce(new Error("Not allowed"));
    mount(); chooseCopy(); await host!.settle();
    expect(controls(host!.tree, "thread-link-fallback")).toHaveLength(1);
    click(host!, "thread-menu");
    expect(controls(host!.tree, "thread-link-fallback")).toHaveLength(0);
    click(host!, "thread-copy-link"); await host!.settle();
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(html()).toContain("Link copied");
  });

  it("dismisses copy feedback when clicking away from the row", async () => {
    mount(); chooseCopy(); await host!.settle();
    expect(html()).toContain("Link copied");
    document.dispatchEvent(new Event("mousedown")); host!.render();
    expect(html()).toContain("Link copied");
    document.dispatchEvent(new Event("click")); host!.render();
    expect(html()).not.toContain("Link copied");
  });
});
