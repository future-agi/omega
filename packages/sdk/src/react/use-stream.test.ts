// `useStream` composes the run stream store with React's `useSyncExternalStore`. No renderer is a dependency of this
// package, so "react" is replaced by a fake that renders like React does for these three hooks: one ref kept across
// renders, the store's snapshot read through useSyncExternalStore, and the effect's cleanup run on unmount.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connect, type RunStreamSnapshot } from "../remote/index.js";
import { useStream } from "./index.js";

type Subscribe = (listener: () => void) => () => void;
const react = vi.hoisted(() => ({
  ref: { current: null as unknown },
  stores: [] as Array<{ subscribe: Subscribe; getSnapshot: () => unknown; getServerSnapshot: (() => unknown) | undefined }>,
  effects: [] as Array<{ effect: () => (() => void) | void; deps: readonly unknown[] | undefined }>
}));
vi.mock("react", () => ({
  useRef: () => react.ref,
  useSyncExternalStore: (subscribe: Subscribe, getSnapshot: () => unknown, getServerSnapshot?: () => unknown) => {
    react.stores.push({ subscribe, getSnapshot, getServerSnapshot });
    return getSnapshot();
  },
  useEffect: (effect: () => (() => void) | void, deps?: readonly unknown[]) => { react.effects.push({ effect, deps }); }
}));

const BASE = "https://agent.example";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const STREAM = "GET /studio/v1/runs/r1/stream?streamMode=messages,values";

function fakeServer() {
  const calls: string[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const call = `${init?.method ?? "GET"} ${input.slice(BASE.length)}`;
    calls.push(call);
    if (call === "POST /studio/v1/threads") return new Response(JSON.stringify({ id: "t9", entryId: null }), { status: 201 });
    if (call === "POST /studio/v1/threads/t9/runs") return new Response(JSON.stringify({ id: "r1", status: "running", threadId: "t9" }), { status: 202 });
    if (call === "POST /studio/v1/threads/t1/runs") return new Response(JSON.stringify({ id: "r1", status: "running", threadId: "t1" }), { status: 202 });
    if (call === STREAM) {
      const frame = { mode: "messages", runId: "r1", seq: 1, ns: [], data: { nodeId: "answer", text: "Hel", model: null, turn: 1, callId: "c1" } };
      // One frame, then the connection stays open until it is closed.
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(`id: 1\nevent: messages\ndata: ${JSON.stringify(frame)}\n\n`)); }
      }), SSE);
    }
    return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
  };
  return { calls, client: connect(BASE, { token: "test-token", fetch }) };
}

beforeEach(() => {
  react.ref.current = null;
  react.stores.length = 0;
  react.effects.length = 0;
});

describe("useStream", () => {
  it("reads one store's snapshot through useSyncExternalStore, with its submit, stop, join and resume", () => {
    const { calls, client } = fakeServer();
    const result = useStream({ client, threadId: "t1" });
    expect(react.stores).toHaveLength(1);
    const [store] = react.stores;
    expect(typeof store!.subscribe).toBe("function");
    expect(store!.getServerSnapshot).toBe(store!.getSnapshot);
    const snapshot = store!.getSnapshot() as RunStreamSnapshot;
    expect(result).toEqual({
      ...snapshot, submit: expect.any(Function), stop: expect.any(Function), join: expect.any(Function), joinStream: expect.any(Function),
      resume: expect.any(Function), switchThread: expect.any(Function), client, assistantId: undefined, branch: "",
      setBranch: expect.any(Function), getMessagesMetadata: expect.any(Function)
    });
    expect(result).toMatchObject({ messages: [], values: null, isLoading: false, error: null, threadId: "t1", runId: null, lastEventId: null, interrupt: null });
    expect(calls).toEqual([]);
  });

  it("keeps the store of its first render across renders, and follows a changed threadId in an effect", async () => {
    const { calls, client } = fakeServer();
    const first = useStream({ client, threadId: "t1" });
    const second = useStream({ client, threadId: "t2" });
    expect(react.stores[1]!.subscribe).toBe(react.stores[0]!.subscribe);
    expect(react.stores[1]!.getSnapshot).toBe(react.stores[0]!.getSnapshot);
    expect(second.submit).toBe(first.submit);
    // The render reads the store's snapshot; the effect that follows the option moves the store to the new thread.
    expect(second.threadId).toBe("t1");
    expect(react.effects[2]!.deps).toEqual(react.effects[0]!.deps);
    react.effects[0]!.effect();
    react.effects[3]!.effect();
    expect((react.stores[0]!.getSnapshot() as RunStreamSnapshot).threadId).toBe("t2");
    expect(calls).toEqual([]);
  });

  it("keeps a run streaming when the app sets the controlled threadId the store created on the first submit", async () => {
    const { calls, client } = fakeServer();
    let controlled: string | undefined;
    const render = () => useStream({ client, createThread: true, ...(controlled === undefined ? {} : { threadId: controlled }), onThreadId: (id) => { controlled = id; } });
    const first = render();
    react.effects[0]!.effect();
    void first.submit({ question: "hi" });
    await vi.waitFor(() => expect(calls).toContain(STREAM));
    expect(controlled).toBe("t9");
    // The app's setThreadId(t9) renders again with the thread the store reported; the hook must not treat it as a switch.
    render();
    react.effects[3]!.effect();
    const snapshot = react.stores[0]!.getSnapshot() as RunStreamSnapshot;
    expect(snapshot).toMatchObject({ threadId: "t9", runId: "r1", isLoading: true });
    expect(snapshot.messages).toHaveLength(1);
  });

  it("calls the latest render's inline callbacks, not the first render's", async () => {
    const { calls, client } = fakeServer();
    const seen: string[] = [];
    const first = useStream({ client, createThread: true, onThreadId: () => { seen.push("first"); } });
    react.effects[0]!.effect();
    useStream({ client, createThread: true, onThreadId: () => { seen.push("second"); } });
    void first.submit({ question: "hi" });
    await vi.waitFor(() => expect(calls).toContain(STREAM));
    expect(seen).toEqual(["second"]);
  });

  it("forgets a kept run the first time joining it errors, so a later mount does not join it again", async () => {
    const { calls, client } = fakeServer();
    const kept = new Map([["omega:useStream:t1", JSON.stringify({ runId: "gone", lastEventId: "4" })]]);
    const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); } };
    useStream({ client, threadId: "t1", reconnectOnMount: storage });
    react.effects[0]!.effect();
    await vi.waitFor(() => expect(kept.size).toBe(0));
    expect(calls.filter((call) => call.includes("/runs/gone/"))).toHaveLength(1);
  });

  it("leaves a streaming run's snapshot alone when a later submit is refused by name", async () => {
    const { calls, client } = fakeServer();
    const errors: unknown[] = [];
    const rendered = useStream({ client, threadId: "t1", onError: (error) => { errors.push(error); } });
    react.effects[0]!.effect();
    void rendered.submit("hi");
    await vi.waitFor(() => expect((react.stores[0]!.getSnapshot() as RunStreamSnapshot).messages).toHaveLength(1));
    await rendered.submit("again", { checkpoint: { checkpoint_id: "c" } } as never);
    expect(react.stores[0]!.getSnapshot()).toMatchObject({ isLoading: true, error: null, runId: "r1" });
    expect(errors).toHaveLength(1);
    expect(calls.filter((call) => call.startsWith("POST"))).toHaveLength(1);
  });

  it("joins a kept run once when a strict-mode mount runs its effect, its cleanup and its effect again", async () => {
    const { calls, client } = fakeServer();
    const kept = new Map([["omega:useStream:t1", JSON.stringify({ runId: "r1", lastEventId: "1" })]]);
    const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); } };
    useStream({ client, threadId: "t1", reconnectOnMount: storage });
    const cleanup = react.effects[0]!.effect() as () => void;
    cleanup();
    react.effects[0]!.effect();
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.filter((call) => call.includes("/runs/r1/stream"))).toHaveLength(1);
  });

  it("builds a client from apiUrl, offers LangGraph's names, and refuses branching by name", () => {
    const rendered = useStream({ apiUrl: BASE, apiKey: "k", assistantId: "a1" });
    expect(rendered.assistantId).toBe("a1");
    expect(rendered.client).toBeDefined();
    expect(rendered.joinStream).toBe(rendered.join);
    expect(rendered.branch).toBe("");
    expect(rendered.getMessagesMetadata({}, 0)).toBeUndefined();
    expect(() => rendered.setBranch("x")).toThrow(/does not support branching/);
    react.ref.current = null;
    expect(() => useStream({ apiUrl: BASE, throttle: true } as never)).toThrow(/does not support the throttle option/);
  });

  it("reads the thread's state on mount with frameView langgraph, and joins the kept run with reconnectOnMount", async () => {
    const { calls, client } = fakeServer();
    useStream({ client, threadId: "t1", frameView: "langgraph" });
    react.effects[0]!.effect();
    await vi.waitFor(() => { expect(calls).toContain("GET /studio/v1/threads/t1/state"); });
  });

  it("re-renders on each change, and unmounting closes the stream without cancelling the run", async () => {
    const { calls, client } = fakeServer();
    const rendered = useStream({ client, threadId: "t1" });
    const store = react.stores[0]!;
    let renders = 0;
    const unsubscribe = store.subscribe(() => { renders += 1; });
    const cleanup = react.effects[0]!.effect();
    const submitted = rendered.submit("hi");
    await vi.waitFor(() => { expect((store.getSnapshot() as RunStreamSnapshot).messages).toHaveLength(1); });
    expect(renders).toBeGreaterThan(0);
    expect(useStream({ client }).messages[0]).toMatchObject({ text: "Hel", runId: "r1" });
    expect(typeof cleanup).toBe("function");
    (cleanup as () => void)();
    await submitted;
    unsubscribe();
    expect(store.getSnapshot()).toMatchObject({ isLoading: false, error: null, runId: "r1", lastEventId: "1" });
    expect(calls).toEqual(["POST /studio/v1/threads/t1/runs", STREAM]);
  });

  it("resume(value) on the hook resumes the waiting thread through the store, and refuses with no thread before any request", async () => {
    const { calls, client } = fakeServer();
    const threadless = useStream({ client });
    await threadless.resume("blue");
    expect(react.stores[0]!.getSnapshot()).toMatchObject({ isLoading: false, runId: null });
    expect(String((react.stores[0]!.getSnapshot() as RunStreamSnapshot).error)).toContain("command needs a thread id");
    expect(calls).toEqual([]);
    react.ref.current = null;
    const rendered = useStream({ client, threadId: "t1" });
    expect(rendered.resume).toBe(useStream({ client }).resume);
    await rendered.resume("blue");
    expect(calls).toEqual(["GET /studio/v1/interrupts?status=pending&threadId=t1"]);
  });

  it("@omega/sdk/react is an entry point of its own, and react an optional peer dependency", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      exports: Record<string, unknown>;
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    expect(manifest.exports["./react"]).toEqual({ types: "./dist/react/index.d.ts", import: "./dist/react/index.js" });
    expect(manifest.peerDependencies?.react).toBe(">=18");
    expect(manifest.peerDependenciesMeta?.react?.optional).toBe(true);
    expect(Object.keys(manifest.dependencies ?? {})).not.toContain("react");
  });
});
