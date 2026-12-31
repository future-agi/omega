// Site-approved Home recovery words (site-claims-gate-studio-home-words-1102 activation-001): each landed literal is
// asserted under its approval's condition. HomeScreen's hooks only; its descendants stay React elements, so events are
// exercised without a DOM, as in home-send.test.tsx (which covers more of the confirmed, changed and refusal records).
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import { AgentCard, type AgentCardProps } from "./AgentCard.js";
import { createConversationIntent, startConversation } from "./start-conversation.js";

const h = vi.hoisted(() => ({
  cursor: 0, values: [] as unknown[], live: true, entriesState: "ready" as "ready" | "loading" | "failed", retrying: false,
  createThread: vi.fn(), runOnThread: vi.fn(), navigate: vi.fn(), retryEntries: vi.fn(), switchedModelOf: vi.fn(async (): Promise<string | undefined> => undefined),
  entry: { id: "support", label: "Support", kind: "workflow", runnable: true, loadError: null },
  connection: { call: vi.fn(), api: {} as unknown, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "Support", source: "manifest" }, server: { name: "omega dev", version: "1" }, store: { kind: "sqlite", location: null } } }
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
  entries: h.entriesState === "ready" ? { state: "ready", value: [h.entry] }
    : h.entriesState === "failed" ? { state: "failed", message: "HTTP 500" } : { state: "loading" },
  lists: { agents: h.entriesState === "ready" ? [h.entry] : [], attention: [] },
  schemas: new Map([[h.entry.id, { input: { schema: { type: "string" } } }]]),
  schemaStates: new Map([[h.entry.id, { state: "ready" }]]), last: new Map(), titles: new Map(), recent: [], known: true, now: 0,
  retryEntries: h.retryEntries, retrying: h.retrying
}) }));
vi.mock("./useHomeKeys.js", () => ({ useHomeKeys: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined,
  useConnection: () => ({ connection: h.connection }),
  useLive: () => h.live
}));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ decisions: [] }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({}) }));
vi.mock("../threads/ThreadsRail.js", () => ({ requestRailOpen: vi.fn(), ThreadsRail: () => null }));
vi.mock("../presets/useModelChoice.js", async (importOriginal) => ({ ...await importOriginal<typeof import("../presets/useModelChoice.js")>(), switchedModelOf: h.switchedModelOf }));
vi.mock("./HomeHistory.js", () => ({ HomeHistory: () => null }));
const { HomeScreen } = await import("./HomeScreen.js");

type Node = ReactElement<Record<string, unknown>>;
function nodes(node: ReactNode): Node[] {
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...Children.toArray(node.props.children as ReactNode).flatMap(nodes)];
}
const render = () => { h.cursor = 0; return nodes(HomeScreen({ navigate: h.navigate })); };
const ask = (input: string) => {
  const card = render().find((node) => node.type === AgentCard)!;
  (card.props.onAsk as AgentCardProps["onAsk"])(input, input);
};
const editDraft = (text: string) => {
  const card = render().find((node) => node.type === AgentCard)!;
  (card.props.draft as { onChange: (text: string) => void }).onChange(text);
};
const settle = async () => { for (let i = 0; i < 15; i += 1) await Promise.resolve(); };
const words = (tree: readonly Node[]) => tree.flatMap((node) => Children.toArray(node.props.children as ReactNode).filter((child) => typeof child === "string")).join(" ");
const button = (tree: readonly Node[], label: string) => tree.find((node) => node.type === "button" && node.props.children === label);
const testId = (tree: readonly Node[], id: string) => tree.find((node) => node.props["data-testid"] === id);

const NOTICE = "Saved input is kept only while this page stays open. Copy it to keep it: reloading or closing the page clears it.";
const SEPARATE = "A separate send may repeat work from the original send. Keep the saved input for review, then send separately from an agent's card.";
const KEEP = "Keep saved input for review";
const RETRY = "Retry this send";
const REVIEW = "Review the original conversation before sending again. Its delivery is not confirmed.";
const CHANGED = "This send could not continue here. Review it in its original project before trying again.";
const HELD = "Review the original send before starting another.";
const CONFIRMED = "Send confirmed in its original project.";
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  h.values = []; h.cursor = 0; h.live = true; h.entriesState = "ready"; h.retrying = false;
  h.entry = { id: "support", label: "Support", kind: "workflow", runnable: true, loadError: null };
  h.connection = { ...h.connection, epoch: 1, gate: { kind: "ready" },
    info: { project: { name: "Support", source: "manifest" }, server: { name: "omega dev", version: "1" }, store: { kind: "sqlite", location: null } } };
  const api = { createThread: h.createThread, runOnThread: h.runOnThread };
  h.connection = { ...h.connection, api, call: vi.fn((read: (api: unknown) => unknown) => read(api)) };
  h.createThread.mockReset().mockResolvedValue({ id: "thread_home", entryId: "support" });
  h.runOnThread.mockReset(); h.navigate.mockReset(); h.retryEntries.mockReset(); h.switchedModelOf.mockClear();
});

describe("STUDIO-HOME-agents-retry", () => {
  it("offers Read agents again after a failed entries read only while live, disabled and busy while retrying", () => {
    h.entriesState = "failed";
    let tree = render();
    const alert = tree.find((node) => node.type === "p" && node.props.role === "alert")!;
    expect(words([alert])).toContain("Studio could not read this project's agents:");
    expect(words([alert])).toContain("HTTP 500");
    const retry = button(tree, "Read agents again")!;
    expect(retry.props["data-testid"]).toBe("home-retry");
    expect(retry.props.disabled).toBe(false);
    expect(retry.props.onClick).toBe(h.retryEntries);
    h.retrying = true;
    tree = render();
    expect(button(tree, "Read agents again")!.props.disabled).toBe(true);
    expect(tree.some((node) => node.props["aria-busy"] === true)).toBe(true);
    h.live = false;
    expect(button(render(), "Read agents again")).toBeUndefined();
    expect(h.createThread).not.toHaveBeenCalled();
  });
});

describe("STUDIO-HOME-W1", () => {
  for (const state of ["ready", "loading", "failed"] as const) for (const live of [false, true]) {
    it(`shows exactly one notice outside disclosures for a retired draft alone (${state}, live=${live}), none without recovery`, () => {
      expect(render().filter((node) => node.type === "p" && node.props.children === NOTICE)).toHaveLength(0);
      editDraft("Unsent words");
      h.connection.epoch += 1;
      h.live = live; h.entriesState = state;
      const tree = render();
      expect(tree.filter((node) => node.type === "p" && node.props.children === NOTICE)).toHaveLength(1);
      const group = testId(tree, "home-recovery")!;
      expect(nodes(group).filter((node) => node.type === "p" && node.props.children === NOTICE)).toHaveLength(1);
      for (const detail of tree.filter((node) => node.type === "details")) expect(words(nodes(detail))).not.toContain(NOTICE);
      expect(h.createThread).not.toHaveBeenCalled();
    });
  }
});

describe("STUDIO-HOME-W2-warning / STUDIO-HOME-W2-button", () => {
  it("shows only for a live send of the same accepted identity that is not busy and not already review-only", async () => {
    h.runOnThread.mockRejectedValue(new Error("response lost"));
    ask("Original question"); await settle();
    expect(words(render())).toContain(SEPARATE);
    expect(button(render(), KEEP)).toBeDefined();
    h.live = false;
    expect(words(render())).not.toContain(SEPARATE);
    expect(button(render(), KEEP)).toBeUndefined();
    h.live = true;
    h.connection.epoch += 1;
    expect(words(render())).not.toContain(SEPARATE);
    expect(button(render(), KEEP)).toBeUndefined();
    h.connection.epoch -= 1;
    const keep = button(render(), KEEP)!;
    (keep.props.onClick as () => void)();
    await settle();
    const tree = render();
    expect(words(tree)).not.toContain(SEPARATE);
    expect(button(tree, KEEP)).toBeUndefined();
    expect(button(tree, RETRY)).toBeUndefined();
    expect(words(tree)).toContain("Original question");
    expect(h.createThread).toHaveBeenCalledTimes(1);
    expect(h.runOnThread).toHaveBeenCalledTimes(1);
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("is hidden while a retry is in flight, when Retry this send is disabled", async () => {
    h.runOnThread.mockRejectedValueOnce(new Error("response lost")).mockImplementationOnce(() => new Promise(() => undefined));
    ask("Original question"); await settle();
    (button(render(), RETRY)!.props.onClick as () => void)();
    const tree = render();
    expect(words(tree)).not.toContain(SEPARATE);
    expect(button(tree, KEEP)).toBeUndefined();
    expect(button(tree, RETRY)!.props.disabled).toBe(true);
    expect(h.runOnThread).toHaveBeenCalledTimes(2);
  });
});

describe("STUDIO-HOME-retry", () => {
  it("is offered only live, unconfirmed, for the same identity, not review-only and with the original entry present", async () => {
    h.runOnThread.mockRejectedValue(new Error("response lost"));
    ask("Original question"); await settle();
    expect(button(render(), RETRY)!.props.disabled).toBe(false);
    h.live = false;
    expect(button(render(), RETRY)).toBeUndefined();
    h.live = true;
    h.connection.epoch += 1;
    expect(button(render(), RETRY)).toBeUndefined();
    h.connection.epoch -= 1;
    expect(button(render(), RETRY)).toBeDefined();
    const original = h.entry;
    h.entry = { ...original, id: "checkout", label: "Checkout" };
    expect(button(render(), RETRY)).toBeUndefined();
    h.entry = original;
    expect(button(render(), RETRY)).toBeDefined();
  });
});

describe("STUDIO-HOME-uncertain-cutoff", () => {
  it("shows the review paragraph only for an unconfirmed same-identity send past its retry cutoff, which offers no retry", async () => {
    h.runOnThread.mockRejectedValue(new Error("response lost"));
    ask("Original question"); await settle();
    expect(words(render())).not.toContain(REVIEW);
    expect(button(render(), RETRY)).toBeDefined();
    const expiredAt = Date.now() + DAY + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(expiredAt);
    try {
      const tree = render();
      expect(words(tree)).toContain(REVIEW);
      expect(button(tree, RETRY)).toBeUndefined();
      h.connection.epoch += 1;
      const moved = render();
      expect(words(moved)).not.toContain(REVIEW);
      expect(words(moved)).toContain(CHANGED);
    } finally { clock.mockRestore(); }
  });

  it("refuses a retry write after the cutoff with the review words and no further request", async () => {
    const api = { createThread: vi.fn().mockResolvedValue({ id: "thread_cutoff", entryId: "support" }), runOnThread: vi.fn().mockRejectedValue(new Error("response lost")) };
    const intent = createConversationIntent();
    const send = () => startConversation(api as never, "support", "Help", "Help", "Support conversation", intent);
    await expect(send()).rejects.toThrow("response lost");
    const expiredAt = Date.now() + DAY + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(expiredAt);
    try { await expect(send()).rejects.toThrow(REVIEW); } finally { clock.mockRestore(); }
    expect(api.createThread).toHaveBeenCalledTimes(1);
    expect(api.runOnThread).toHaveBeenCalledTimes(1);
  });
});

describe("STUDIO-HOME-original-retry-only", () => {
  it("starts with the model that the agent was switched to, and a repeated send keeps the one it was first sent with", async () => {
    h.switchedModelOf.mockResolvedValueOnce("openai:gpt-6-luna");
    h.runOnThread.mockRejectedValueOnce(new Error("response lost")).mockResolvedValue({ id: "run_1" });
    ask("Original question"); await settle();
    ask("Original question"); await settle();
    expect(h.runOnThread.mock.calls.map((call) => call[1])).toEqual([{ input: "Original question", model: "openai:gpt-6-luna" }, { input: "Original question", model: "openai:gpt-6-luna" }]);
    expect(h.switchedModelOf).toHaveBeenCalledTimes(1);
  });

  it("blocks a different send from Home while the original is held, without offering it as a retry", async () => {
    h.runOnThread.mockRejectedValue(new Error("response lost"));
    ask("Original question"); await settle();
    ask("A different question"); await settle();
    const tree = render();
    expect(words(tree)).toContain(HELD);
    expect(h.createThread).toHaveBeenCalledTimes(1);
    expect(h.runOnThread).toHaveBeenCalledTimes(1);
    expect(h.runOnThread.mock.calls.every((call) => call[1].input === "Original question")).toBe(true);
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("refuses different input on a held intent without another write", async () => {
    const api = { createThread: vi.fn().mockResolvedValue({ id: "thread_held", entryId: "support" }), runOnThread: vi.fn().mockRejectedValue(new Error("response lost")) };
    const intent = createConversationIntent();
    await expect(startConversation(api as never, "support", "Help", "Help", "Support conversation", intent)).rejects.toThrow("response lost");
    await expect(startConversation(api as never, "support", "Other", "Other", "Support conversation", intent)).rejects.toThrow(HELD);
    expect(api.createThread).toHaveBeenCalledTimes(1);
    expect(api.runOnThread).toHaveBeenCalledTimes(1);
  });
});

describe("STUDIO-HOME-saved-input", () => {
  it("labels live disclosures, the retained-draft region and its read-only field Saved input; offline input is plain text", async () => {
    h.runOnThread.mockRejectedValue(new Error("response lost"));
    ask("Original question"); await settle();
    editDraft("Unsent words");
    h.connection.epoch += 1;
    let tree = render();
    const review = testId(tree, "home-send-review")!;
    expect(nodes(review).find((node) => node.type === "summary")!.props.children).toBe("Saved input");
    const drafts = testId(tree, "home-draft-review")!;
    expect(drafts.props["aria-label"]).toBe("Saved input");
    expect(nodes(drafts).find((node) => node.type === "summary")!.props.children).toBe("Saved input");
    const field = nodes(drafts).find((node) => node.type === "textarea")!;
    expect(field.props["aria-label"]).toBe("Saved input");
    expect(field.props.readOnly).toBe(true);
    expect(field.props.value).toBe("Unsent words");
    h.live = false;
    tree = render();
    expect(tree.some((node) => node.type === "details" || node.type === "summary" || node.type === "textarea")).toBe(false);
    expect(nodes(testId(tree, "home-send-review")!).find((node) => node.type === "pre")!.props.children).toBe("Original question");
    expect(nodes(testId(tree, "home-draft-review")!).find((node) => node.type === "pre")!.props.children).toBe("Unsent words");
  });
});

describe("STUDIO-HOME-unconfirmed", () => {
  it("names an in-flight first send Send not confirmed: with Starting… inside the Send review region", async () => {
    h.runOnThread.mockImplementation(() => new Promise(() => undefined));
    ask("Original question"); await settle();
    const review = testId(render(), "home-send-review")!;
    expect(review.props["aria-label"]).toBe("Send review");
    expect(words(nodes(review))).toContain("Send not confirmed:");
    expect(words(nodes(review))).toContain("Starting…");
    expect(words(nodes(review))).not.toContain("Send confirmed in its original project.");
    expect(h.navigate).not.toHaveBeenCalled();
  });
});

describe("STUDIO-HOME-W3", () => {
  it("shows the neutral changed-send words for a noncurrent, unconfirmed send, with no retry", async () => {
    h.runOnThread.mockRejectedValue(new Error("response lost"));
    ask("Original question"); await settle();
    expect(words(render())).not.toContain(CHANGED);
    h.connection.api = {}; // An accepted client change: the send's identity is no longer current.
    const tree = render();
    const review = testId(tree, "home-send-review")!;
    expect(words(nodes(review))).toContain("Send not confirmed:");
    expect(words(nodes(review))).toContain(CHANGED);
    expect(button(tree, RETRY)).toBeUndefined();
    expect(h.createThread).toHaveBeenCalledTimes(1);
    expect(h.runOnThread).toHaveBeenCalledTimes(1);
  });

  it("refuses to write with the changed-send words once Home is no longer current", async () => {
    const api = { createThread: vi.fn(), runOnThread: vi.fn() };
    const send = startConversation(api as never, "support", "Help", "Help", "Support conversation", createConversationIntent(), () => false);
    await expect(send).rejects.toThrow(CHANGED);
    expect(api.createThread).not.toHaveBeenCalled();
    expect(api.runOnThread).not.toHaveBeenCalled();
  });
});

describe("STUDIO-HOME-C1-confirmed", () => {
  it("says a send whose run POST resolved is confirmed, regardless of currency or age, without unconfirmed or review words or retry", async () => {
    let resolve: (value: { id: string }) => void = () => undefined;
    h.runOnThread.mockImplementation(() => new Promise<{ id: string }>((done) => { resolve = done; }));
    ask("Original question"); await settle();
    expect(words(render())).not.toContain(CONFIRMED);
    h.connection.epoch += 1; // Identity moves while the run POST is on its way: the receipt is kept, Home does not navigate.
    resolve({ id: "run_confirmed" }); await settle();
    let review = testId(render(), "home-send-review")!;
    expect(words(nodes(review))).toContain(CONFIRMED);
    expect(words(nodes(review))).not.toContain("Send not confirmed:");
    h.connection.epoch -= 1;
    const expiredAt = Date.now() + DAY + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(expiredAt);
    try {
      const tree = render();
      review = testId(tree, "home-send-review")!;
      expect(words(nodes(review))).toContain(CONFIRMED);
      expect(words(nodes(review))).not.toContain("Send not confirmed:");
      expect(words(nodes(review))).not.toContain(REVIEW);
      expect(button(tree, RETRY)).toBeUndefined();
    } finally { clock.mockRestore(); }
    expect(h.createThread).toHaveBeenCalledTimes(1);
    expect(h.runOnThread).toHaveBeenCalledTimes(1);
    expect(h.navigate).not.toHaveBeenCalled();
  });
});

describe("STUDIO-HOME-send-rejected", () => {
  it("labels an explicit refusal beside the original card Send rejected:, with no retained send review", async () => {
    h.runOnThread.mockRejectedValueOnce(new StudioClientError(422, "invalid_input", "Invalid input"));
    ask("Rejected question"); await settle();
    const tree = render();
    const alert = tree.find((node) => node.type === "p" && node.props.role === "alert")!;
    expect(words([alert])).toContain("Send rejected:");
    expect(words([alert])).toContain("Invalid input");
    expect(words([alert])).not.toContain("Send not confirmed:");
    expect(testId(tree, "home-send-review")).toBeUndefined();
    expect(h.navigate).not.toHaveBeenCalled();
  });
});
