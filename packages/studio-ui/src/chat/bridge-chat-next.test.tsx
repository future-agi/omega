// @vitest-environment jsdom
// A conversation with a graph on the page itself, message by message, with a slow line: each read of a run lands when the test says so. The chat
// never gives way to the graph in between, and the message box stays the one that was there, with the cursor in it.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioProjectState } from "@omega/studio-protocol/client";
import type { GraphRoute } from "../router/routes.js";
import { BridgeChatScreen } from "./BridgeChatScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
interface Page {
  project: StudioProjectState;
  graphs: number;
  reads: Map<string, (run: unknown) => void>;
  frames: ((frame: { event: string; data: string }) => void)[];
  render: () => void;
}
const held = vi.hoisted(() => ({
  project: { runs: {}, threads: {}, interrupts: {} },
  graphs: 0,
  reads: new Map(),
  frames: [],
  render: () => undefined,
})) as unknown as Page;

vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const api = {
    getRun: (id: string) => new Promise((resolve) => held.reads.set(id, resolve)),
    entry: async () => ({
      id: "graph",
      kind: "bridge",
      framework: "langgraph",
      label: "Claims",
      runnable: true,
    }),
    entrySchemas: async () => ({
      entryId: "graph",
      input: {
        source: "manifest",
        schema: { type: "object", properties: { messages: { type: "array" } } },
      },
    }),
    sendChatMessage: async () => ({ id: "run_3" }),
    streamRunModes: (
      _run: string,
      _modes: unknown,
      options: { onFrame: Page["frames"][number] },
    ) => {
      held.frames.push(options.onFrame);
      return { done: new Promise(() => undefined) };
    },
  };
  const read = {
    connection: {
      api,
      info: undefined,
      report: () => undefined,
      call: (ask: (from: typeof api) => unknown) => Promise.resolve(ask(api)),
    },
    epoch: 0,
    gate: { kind: "ready" },
  };
  return {
    ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
    useConnection: () => read,
    useOptionalConnection: () => read,
  };
});
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...(await original<typeof import("../changes/ProjectProvider.js")>()),
  useProject: () => ({ project: held.project, version: 0, live: true }),
}));
vi.mock("../gen-ui/load.js", async (original) => ({
  ...(await original<typeof import("../gen-ui/load.js")>()),
  loadEntryUi: async () => ({ entries: [] }),
}));
vi.mock("../app/EntryView.js", async (original) => ({
  ...(await original<typeof import("../app/EntryView.js")>()),
  EntryView: () => {
    held.graphs += 1;
    return <div data-testid="graph" />;
  },
}));
vi.mock("./Composer.js", () => ({
  Composer: ({
    onSend,
  }: {
    readonly onSend: (text: string, images: readonly never[]) => Promise<boolean>;
  }) => {
    const [text, setText] = useState("");
    return (
      <>
        <textarea value={text} onChange={(event) => setText(event.target.value)} />
        <button
          type="button"
          data-testid="send"
          onClick={() => {
            void onSend("And now?", []);
          }}
        >
          Send
        </button>
      </>
    );
  },
}));

const said = (
  id: string,
  status: string,
  messages: readonly (readonly [string, string])[] | undefined,
  asked?: string,
) => ({
  id,
  workflowId: "bridge",
  traceId: "t",
  status,
  createdAt: `2026-01-01T00:00:0${id.at(-1)}Z`,
  updatedAt: "",
  startedAt: "",
  endedAt: null,
  supersteps: 1,
  steps: [],
  threadId: "thread_1",
  entryId: "graph",
  output:
    messages === undefined
      ? status === "failed"
        ? { error: "KeyError" }
        : null
      : { messages: messages.map(([type, content]) => ({ type, content })) },
  checkpoints:
    asked === undefined
      ? []
      : [
          {
            id: "cp",
            phase: "running",
            superstep: 0,
            createdAt: "",
            completedNodeIds: [],
            scheduledNodeIds: [],
            matchedEdgeIds: [],
            nextNodeIds: ["agent"],
            state: { input: { messages: [{ role: "user", content: asked }] } },
          },
        ],
});
const summary = (id: string, status: string) => ({
  id,
  status,
  updatedAt: `2026-01-01T00:00:0${id.at(-1)}Z`,
  threadId: "thread_1",
  entryId: "graph",
  toolCallWaiting: false,
  attempt: 1,
  lastCheckpointId: null,
});
const project = (statuses: Readonly<Record<string, string>>): StudioProjectState =>
  ({
    runs: Object.fromEntries(
      Object.entries(statuses).map(([id, status]) => [id, summary(id, status)]),
    ),
    threads: { thread_1: { lastRunId: Object.keys(statuses).at(-1) } },
    interrupts: {},
  }) as unknown as StudioProjectState;

let root: Root, host: HTMLElement;
/** The run's read lands. */
const land = (id: string, run: unknown) =>
  act(async () => {
    held.reads.get(id)!(run);
  });
const moved = (statuses: Readonly<Record<string, string>>) =>
  act(async () => {
    held.project = project(statuses);
    held.render();
  });
const words = (text: string) =>
  act(async () => {
    held.frames.at(-1)!({
      event: "messages",
      data: JSON.stringify({
        mode: "messages",
        runId: "run_3",
        seq: 1,
        ns: [],
        data: { callId: "a", text },
      }),
    });
  });
const chat = () =>
  host
    .querySelector('[data-testid="bridge-chat"]')
    ?.querySelector(".chat-list")
    ?.textContent?.trim();
function Screen({ first }: { readonly first: string }) {
  const [route, setRoute] = useState<GraphRoute>({
    kind: "thread",
    threadId: "thread_1",
    runId: first,
    xray: 0,
    view: "transcript",
  } as GraphRoute);
  const [, again] = useState(0);
  held.render = () => again((n) => n + 1);
  return (
    <BridgeChatScreen
      entryId="graph"
      route={route}
      navigate={(next) => setRoute(next as GraphRoute)}
      theme="light"
      onThreadChange={() => undefined}
    />
  );
}
const answered = [
  ["human", "Refund order 7"],
  ["ai", "Done: 20 EUR."],
] as const;
/** The page at the thread's second run, which had no answer, and the message box in use. */
async function open(second: string): Promise<HTMLTextAreaElement> {
  held.project = project({ run_1: "succeeded", run_2: second });
  await act(async () => {
    root.render(<Screen first="run_2" />);
  });
  await land("run_2", said("run_2", second, undefined, "And order 8?"));
  await land("run_1", said("run_1", "succeeded", answered));
  const box = host.querySelector("textarea")!;
  box.focus();
  held.graphs = 0;
  return box;
}
beforeEach(() => {
  held.reads.clear();
  held.frames.length = 0;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("the next message of a chat with a graph", () => {
  it.each(["failed", "cancelled", "interrupted"])(
    "after a %s one: the chat stays while the new run is not read yet, and so does the message box",
    async (second) => {
      const box = await open(second);
      expect(chat()).toMatch(/^Refund order 7Done: 20 EUR\.And order 8\?/);
      await act(async () => {
        host.querySelector<HTMLElement>('[data-testid="send"]')!.click();
      });
      // The run is on no list yet, then on it; its read is still under way.
      const waiting = "Refund order 7Done: 20 EUR.And now?Working on it…";
      expect(chat()).toBe(waiting);
      await moved({ run_1: "succeeded", run_2: second, run_3: "queued" });
      await moved({ run_1: "succeeded", run_2: second, run_3: "running" });
      expect(chat()).toBe(waiting);
      await land("run_3", said("run_3", "running", undefined, "And now?"));
      expect(chat()).toBe(waiting);
      // The words as they come stay until the finished message is there, also when the run has ended and is not read yet.
      await words("All ");
      expect(chat()).toBe("Refund order 7Done: 20 EUR.And now?All");
      await moved({ run_1: "succeeded", run_2: second, run_3: "succeeded" });
      expect(chat()).toBe("Refund order 7Done: 20 EUR.And now?All");
      await land(
        "run_3",
        said("run_3", "succeeded", [...answered, ["human", "And now?"], ["ai", "All done."]]),
      );
      expect(chat()).toBe("Refund order 7Done: 20 EUR.And now?All done.");
      expect([
        held.graphs,
        host.querySelector("textarea") === box,
        document.activeElement === box,
      ]).toEqual([0, true, true]);
    },
  );

  it("keeps the newest words in view while the answer grows, unless the reader scrolled up; their own next message brings the end back", async () => {
    const grown: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(tell: () => void) {
          grown.push(tell);
        }
        observe() {
          /* told by the test */
        }
        disconnect() {
          /* nothing is kept */
        }
      },
    );
    await open("failed");
    const box = host.querySelector<HTMLElement>('[data-testid="chat-transcript"]')!;
    let height = 1000;
    Object.defineProperties(box, {
      scrollHeight: { get: () => height },
      clientHeight: { value: 400 },
    });
    /** The browser's own scroll event follows each change of the place. */
    const at = (place: number, by?: string) =>
      act(async () => {
        if (by !== undefined) box.dispatchEvent(new Event(by, { bubbles: true }));
        box.scrollTop = place;
        box.dispatchEvent(new Event("scroll"));
      });
    const grow = (to: number) =>
      act(async () => {
        height = to;
        for (const tell of grown) tell();
      });
    await act(async () => {
      host.querySelector<HTMLElement>('[data-testid="send"]')!.click();
    });
    await grow(1200);
    expect(box.scrollTop).toBe(1200);
    // A scroll of the page itself says nothing about the reader.
    await at(300);
    await grow(1300);
    expect(box.scrollTop).toBe(1300);
    await at(500, "wheel");
    await grow(1500);
    await moved({ run_1: "succeeded", run_2: "failed", run_3: "succeeded" });
    await land(
      "run_3",
      said("run_3", "succeeded", [...answered, ["human", "And now?"], ["ai", "All done."]]),
    );
    expect(box.scrollTop).toBe(500);
    await at(1090, "wheel");
    await grow(1600);
    expect(box.scrollTop).toBe(1600);
    // The browser tells of that move late: a fast answer has grown again, and the reader has not moved.
    height = 2100;
    await act(async () => {
      box.dispatchEvent(new Event("scroll"));
    });
    await grow(2100);
    expect(box.scrollTop).toBe(2100);
    // A text that got shorter takes the place along, to its end; the first small step of a way up holds.
    height = 1800;
    await at(1400);
    await grow(1900);
    expect(box.scrollTop).toBe(1900);
    await at(1490, "wheel");
    await grow(2000);
    expect(box.scrollTop).toBe(1490);
    await at(200, "wheel");
    await act(async () => {
      host.querySelector<HTMLElement>('[data-testid="send"]')!.click();
    });
    vi.unstubAllGlobals();
  });

  it("keeps the chat also when another page sent it: the run is known by its name only", async () => {
    const box = await open("failed");
    await act(async () => {
      root.render(<Screen key="by the thread" first={undefined as never} />);
    });
    await land("run_2", said("run_2", "failed", undefined, "And order 8?"));
    await land("run_1", said("run_1", "succeeded", answered));
    held.graphs = 0;
    await moved({ run_1: "succeeded", run_2: "failed", run_3: "running" });
    expect(chat()).toBe("Refund order 7Done: 20 EUR.Working on it…");
    expect(held.graphs).toBe(0);
    expect(box.isConnected).toBe(false);
  });
});
