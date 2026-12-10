// A fresh `omega init` project on Home. omega dev serves its omega.workflow.json and omega.agent.json with no
// omega.studio.json, so neither entry declares an input schema. The agent's card is a message box whose Enter starts
// its chat (the new thread's first chat message, as Chat sends one, so Chat shows it); the workflow's card takes text,
// as `omega workflow run --input "hello"` gives it; and a chat agent is never offered "any JSON value". HomeScreen's
// hooks only, as in home-send.test.tsx: its descendants stay React elements, and a card is expanded by calling it.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioEntry } from "@omega/studio-protocol/client";
import { AgentCard, type AgentCardProps } from "./AgentCard.js";
import { entryInput } from "./agent-input.js";

type FixtureEntry = {
  id: string; kind: string; label: string; source: { module: string; export: string | null }; runnable: boolean; loadError: null;
};
const h = vi.hoisted(() => ({
  cursor: 0, values: [] as unknown[],
  entries: [] as FixtureEntry[],
  /** Declared input schemas by entry id; an entry missing here declares none (the server sends `input: null`). */
  declared: new Map<string, unknown>(),
  createThread: vi.fn(), runOnThread: vi.fn(), sendChatMessage: vi.fn(), navigate: vi.fn(),
  connection: { call: vi.fn(), api: {} as unknown, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "hello", source: "fallback" }, server: { name: "omega dev", version: "1" }, store: { kind: "sqlite", location: null } } }
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useEffect: () => undefined,
  useState: (initial: unknown) => {
    const index = h.cursor++;
    if (!(index in h.values)) h.values[index] = typeof initial === "function" ? initial() : initial;
    return [h.values[index], (value: unknown) => { h.values[index] = typeof value === "function" ? value(h.values[index]) : value; }];
  },
  useRef: (initial: unknown) => {
    const index = h.cursor++;
    if (!(index in h.values)) h.values[index] = { current: initial };
    return h.values[index];
  }
}));
vi.mock("./useHome.js", () => ({ useHome: () => ({
  entries: { state: "ready", value: h.entries },
  lists: { agents: h.entries, attention: [] },
  schemas: new Map(h.entries.map((entry) => [entry.id, {
    protocol: "studio-schemas/1", entryId: entry.id, output: null, state: null, tools: [],
    input: h.declared.has(entry.id) ? { source: "manifest", schema: h.declared.get(entry.id) } : null
  }])),
  schemaStates: new Map(h.entries.map((entry) => [entry.id, { state: "ready" }])), last: new Map(), titles: new Map(), recent: [], known: true, now: 0
}) }));
vi.mock("./useHomeKeys.js", () => ({ useHomeKeys: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined,
  useConnection: () => ({ connection: h.connection }),
  useLive: () => true
}));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ decisions: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({}) }));
vi.mock("../threads/ThreadsRail.js", () => ({ requestRailOpen: vi.fn(), ThreadsRail: () => null }));
vi.mock("./HomeHistory.js", () => ({ HomeHistory: () => null }));
const { HomeScreen } = await import("./HomeScreen.js");

type Node = ReactElement<Record<string, unknown>>;
function nodes(node: ReactNode): Node[] {
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...Children.toArray(node.props.children as ReactNode).flatMap(nodes)];
}
/** A card as it renders: AgentCard's own render, with the function components inside it (its actions, icons) called. */
function expand(node: ReactNode): Node[] {
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  if (typeof node.type === "function") return expand((node.type as (props: unknown) => ReactNode)(node.props));
  return [node, ...Children.toArray(node.props.children as ReactNode).flatMap(expand)];
}
const home = () => { h.cursor = 0; return nodes(HomeScreen({ navigate: h.navigate })); };
function card(entryId: string): Node[] {
  const element = home().find((node) => node.type === AgentCard && (node.props.entry as StudioEntry).id === entryId);
  expect(element, `a card for ${entryId}`).toBeDefined();
  const render = (AgentCard as unknown as { render(props: AgentCardProps, ref: null): ReactNode }).render;
  return expand(render(element!.props as unknown as AgentCardProps, null));
}
const byTestId = (tree: readonly Node[], id: string) => tree.filter((node) => node.props["data-testid"] === id);
const words = (tree: readonly Node[]) => tree.flatMap((node) => Children.toArray(node.props.children as ReactNode)
  .filter((child) => typeof child === "string" || typeof child === "number")).join(" ").replace(/\s+/g, " ").trim();
const settle = async () => { for (let i = 0; i < 15; i += 1) await Promise.resolve(); };
/** Types into the card's box (Home keeps the text), then presses Enter in it: the card's form submits. */
function typeAndEnter(entryId: string, typed: string): void {
  const box = byTestId(card(entryId), "ask-box")[0]!;
  (box.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: typed } });
  const tree = card(entryId);
  expect(byTestId(tree, "ask-box")[0]!.props.value).toBe(typed);
  const form = tree.find((node) => node.type === "form")!;
  const preventDefault = vi.fn();
  (form.props.onSubmit as (event: { preventDefault: () => void }) => void)({ preventDefault });
  expect(preventDefault).toHaveBeenCalled();
}

// What `omega init` writes: "<Name> Workflow" first (omega.workflow.json), then the agent "<Name>" (omega.agent.json).
const WORKFLOW: FixtureEntry = {
  id: "workflow", kind: "workflow", label: "Hello Workflow", source: { module: "omega.workflow.json", export: null }, runnable: true, loadError: null
};
const AGENT: FixtureEntry = { id: "agent", kind: "agent", label: "Hello", source: { module: "omega.agent.json", export: null }, runnable: true, loadError: null };

beforeEach(() => {
  h.values = []; h.cursor = 0;
  h.entries = [WORKFLOW, AGENT];
  h.declared = new Map();
  const api = { createThread: h.createThread, runOnThread: h.runOnThread, sendChatMessage: h.sendChatMessage };
  // A new connection object each test: Home's sends and drafts are kept per connection.
  h.connection = { ...h.connection, epoch: 1, gate: { kind: "ready" }, api, call: vi.fn((read: (api: unknown) => unknown) => read(api)),
    info: { project: { name: "hello", source: "fallback" }, server: { name: "omega dev", version: "1" }, store: { kind: "sqlite", location: null } } };
  h.createThread.mockReset().mockResolvedValue({ id: "thread_home", entryId: "agent" });
  h.runOnThread.mockReset().mockResolvedValue({ id: "run_workflow" });
  h.sendChatMessage.mockReset().mockResolvedValue({ id: "run_chat" });
  h.navigate.mockReset();
});

describe("a fresh omega init project's Home", () => {
  it("init agent card: message box, Enter starts chat", async () => {
    const tree = card("agent");
    const box = byTestId(tree, "ask-box");
    expect(box).toHaveLength(1);
    expect(box[0]!.type).toBe("input");
    expect(box[0]!.props.placeholder).toBe("Message Hello…");
    expect(words(tree)).toContain("Message Hello");
    expect(words(tree)).not.toContain("any JSON value");
    expect(byTestId(tree, "card-run")).toEqual([]);

    typeAndEnter("agent", "  Hi there  ");
    await settle();
    // The conversation is named by what was asked, and its first message is a chat message at the top of the thread.
    expect(h.createThread).toHaveBeenCalledWith({ entryId: "agent", name: "Hi there" }, expect.any(String));
    expect(h.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(h.sendChatMessage).toHaveBeenCalledWith("thread_home", { message: "Hi there", after: null },
      { background: true, idempotencyKey: expect.any(String) });
    expect(h.runOnThread).not.toHaveBeenCalled();
    expect(h.navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_home", runId: "run_chat", xray: 0 });
  });

  it("init workflow card: text input", async () => {
    const tree = card("workflow");
    const box = byTestId(tree, "ask-box");
    expect(box).toHaveLength(1);
    expect(box[0]!.type).toBe("input");
    expect(box[0]!.props.placeholder).toBe("Ask Hello Workflow…");
    // The first card's box is where Home puts focus, so typing and Enter is a first run.
    expect(box[0]!.props["data-card-primary"]).toBe(true);
    expect(words(tree)).not.toContain("any JSON value");
    expect(byTestId(tree, "card-run")).toEqual([]);

    typeAndEnter("workflow", "hello");
    await settle();
    // What `omega workflow run omega.workflow.json --input "hello"` gives it: the text itself.
    expect(h.createThread).toHaveBeenCalledWith({ entryId: "workflow", name: "hello" }, expect.any(String));
    expect(h.runOnThread).toHaveBeenCalledWith("thread_home", { input: "hello" }, { background: true, idempotencyKey: expect.any(String) });
    expect(h.sendChatMessage).not.toHaveBeenCalled();
    expect(h.navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_home", runId: "run_workflow", xray: 0 });
  });

  it("no 'any JSON value' on a chat agent", () => {
    const sources = [{ module: "omega.agent.json", export: null }, { module: "./src/support.ts", export: "support" }];
    for (const kind of ["agent", "omega-agent"]) {
      for (const source of sources) {
        for (const declared of [undefined, {}]) {
          h.entries = [{ id: "support", kind, label: "Support", source, runnable: true, loadError: null }];
          h.declared = declared === undefined ? new Map() : new Map([["support", declared]]);
          const where = `${kind} from ${source.module}, ${declared === undefined ? "no input declared" : "input {}"}`;
          const tree = card("support");
          expect(words(tree), where).not.toContain("any JSON value");
          expect(byTestId(tree, "ask-box").map((node) => node.props.placeholder), where).toEqual(["Message Support…"]);
          expect(byTestId(tree, "card-run"), where).toEqual([]);
        }
      }
    }
    // What an agent does declare still decides: a text schema keeps its plain ask box, a form keeps its fields and Open.
    const agent = { kind: "agent", source: { module: "./src/support.ts", export: "support" } };
    expect(entryInput(agent, { type: "string" })).toEqual({ kind: "text" });
    expect(entryInput(agent, { type: "object", properties: { order_id: { type: "string" }, amount: { type: "number" } }, required: ["order_id", "amount"] }))
      .toEqual({ kind: "structured", fields: ["order_id", "amount"] });
  });

  it("says where its input is given, and keeps Open, on a module workflow that declares no input", () => {
    h.entries = [{ id: "router", kind: "workflow", label: "Router", source: { module: "./src/router.ts", export: "workflow" }, runnable: true, loadError: null }];
    const tree = card("router");
    expect(words(tree)).toContain("Takes a JSON input, typed on its page");
    expect(words(tree)).not.toContain("any JSON value");
    expect(byTestId(tree, "card-run")).toHaveLength(1);
    expect(byTestId(tree, "ask-box")).toEqual([]);
  });

  it("a retried chat send is the same chat message on the same thread, under the same key", async () => {
    h.sendChatMessage.mockReset().mockRejectedValueOnce(new Error("response lost")).mockResolvedValue({ id: "run_chat" });
    typeAndEnter("agent", "Hi there");
    await settle();
    expect(h.navigate).not.toHaveBeenCalled();
    const retry = home().find((node) => node.type === "button" && node.props.children === "Retry this send");
    expect(retry).toBeDefined();
    (retry!.props.onClick as () => void)();
    await settle();
    expect(h.createThread).toHaveBeenCalledTimes(1);
    expect(h.sendChatMessage).toHaveBeenCalledTimes(2);
    const [first, second] = h.sendChatMessage.mock.calls as [string, unknown, { idempotencyKey: string }][];
    expect(second![0]).toBe("thread_home");
    expect(second![1]).toEqual({ message: "Hi there", after: null });
    expect(second![2].idempotencyKey).toBe(first![2].idempotencyKey);
    expect(h.runOnThread).not.toHaveBeenCalled();
    expect(h.navigate).toHaveBeenCalledWith({ kind: "thread", threadId: "thread_home", runId: "run_chat", xray: 0 });
  });
});
