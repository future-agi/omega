// A conversation the server names by its own id is titled in the conversations list by the first words of its first
// message (as Home and the header title it), "New conversation" while that is unread or when there is none: never a
// fragment of its id ("Conversation 715665"). A name of its own, or "Conversation N", is shown as given.
// Pure functions, and the real rail with its list hook and the first-input reads stubbed; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioThread } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { EMPTY_PROJECT_STORE } from "../changes/project-store.js";
import { ActionHost } from "../presets/actions.test-helpers.js";
import type { RailThread } from "./shown-thread.js";
import { ThreadsRail, type ThreadsRailProps } from "./ThreadsRail.js";
import { threadLabels, threadTitle } from "./thread-words.js";

const inputs = vi.hoisted(() => new Map<string, string | null>());
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => context }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ ...EMPTY_PROJECT_STORE, ready: true, setLeaving: vi.fn() }) }));
vi.mock("../app/hooks.js", () => ({ useLoad: () => ({ state: "ready", value: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../run/shown-run.js", () => ({ useToolWaitingRuns: () => new Set<string>() }));
vi.mock("../home/first-inputs.js", () => ({ useFirstInputs: () => inputs }));
vi.mock("./ThreadRow.js", () => ({
  ThreadRow: ({ shown, labelled, name }: { shown: RailThread; labelled?: { label: string }; name?: string }) => (
    <li data-thread={shown.thread.id} data-name={name}>{labelled?.label}</li>)
}));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "titles", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const thread = (id: string, name: string, runs: readonly string[] = []): StudioThread => ({
  id, name, entryId: "support", metadata: {}, status: "idle",
  runs: runs.map((runId) => ({ id: runId, status: "succeeded", toolCallWaiting: false })), runCount: runs.length, lastRunId: runs.at(-1) ?? null,
  lastRunStatus: runs.length === 0 ? null : "succeeded", createdAt: "2020-01-01T00:00:00Z", updatedAt: "2020-01-01T00:00:00Z"
});
let context: ReturnType<typeof useConnection>;
let props: ThreadsRailProps;
let host: ActionHost | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { localStorage: { getItem: () => "open", setItem: vi.fn() } }));
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  context = { connection, epoch: 1, gate: { kind: "ready", info } };
  vi.spyOn(connection.api, "listThreads").mockResolvedValue({
    threads: [thread("thread_715665ab", "thread_715665ab", ["run_1"]), thread("thread_99887766", "thread_99887766", ["run_2"]), thread("thread_3", "Billing")],
    total: 3, nextOffset: null
  });
  props = { entryId: "support", currentThreadId: undefined, currentRunId: undefined, refresh: "", stateless: false,
    navigate: vi.fn(), onChange: vi.fn(), newConversation: false };
  inputs.clear();
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("threadTitle", () => {
  it("titles a conversation named by its id with its first message's words", () => {
    expect(threadTitle(thread("thread_715665ab", "thread_715665ab"), "Where is my refund for A-1042?")).toBe("Where is my refund for A-1042?");
  });
  it("says New conversation while the first message is unread, or when there is none", () => {
    expect(threadTitle(thread("thread_715665ab", "thread_715665ab"), undefined)).toBe("New conversation");
    expect(threadTitle(thread("thread_715665ab", "thread_715665ab"), null)).toBe("New conversation");
  });
  it("keeps a name of its own, and Conversation N, as given", () => {
    expect(threadTitle(thread("thread_1", "Billing"), "hello")).toBe("Billing");
    expect(threadTitle(thread("thread_1", "Conversation 4"), "hello")).toBe("Conversation 4");
  });
  it("labels the list with the titles given", () => {
    const shown = [thread("thread_715665ab", "thread_715665ab"), thread("thread_2", "Billing")];
    const labels = threadLabels(shown, Date.parse("2020-01-01T00:00:00Z"), new Map([["thread_715665ab", "Where is my refund"]]));
    expect(labels.get("thread_715665ab")?.label).toBe("Where is my refund");
    expect(labels.get("thread_2")?.label).toBe("Billing");
  });
});

describe("the conversations list", () => {
  it("titles each row by its first message, never by a fragment of its id", async () => {
    inputs.set("run_1", "Where is my refund for A-1042?");
    host = new ActionHost(() => <ThreadsRail {...props} />);
    await vi.advanceTimersByTimeAsync(200); await host.settle();
    const html = renderToStaticMarkup(host.tree);
    expect(html).toContain("Where is my refund for A-1042?");
    expect(html).toContain('data-name="Where is my refund for A-1042?"');
    expect(html).toContain("New conversation");
    expect(html).toContain("Billing");
    expect(html).not.toMatch(/Conversation 715665|Conversation 998877/);
  });
});
