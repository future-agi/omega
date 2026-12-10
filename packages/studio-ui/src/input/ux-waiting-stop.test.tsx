// A turn that waits for your decision can be stopped (STUDIO-10X §6.4). Under a workflow turn waiting for a decision the
// composer bar offers Stop under its waiting line, where the running turn's Cancel was, and Stop cancels that run (the
// server ends a waiting workflow run at once). That Stop has no key: ⌘. stays the pause bar's (and a running turn's).
// A waiting Omega Agents turn ends by its decision, never a cancel (the server refuses one), so its line says what
// Reject does: it denies the calls and the agent carries on without them. Real hooks on the Node lifecycle host (presets/actions.test-helpers.ts); a synthetic window hears ⌘.
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatView } from "@omega/studio-protocol/client";
import { ChatView } from "../chat/ChatView.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { Composer, type ComposerProps } from "./Composer.js";
import { ComposerBar } from "./ComposerBar.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

// What the chat page holds for an Omega Agents conversation (useChat): its chat view as read.
const held = vi.hoisted(() => ({ view: undefined as StudioChatView | undefined }));
vi.mock("../chat/useChat.js", async (original) => ({
  ...(await original<typeof import("../chat/useChat.js")>()),
  useChat: () => ({
    view: held.view, live: undefined, loading: false, problem: undefined, sending: false,
    send: async () => false, edit: async () => false, retry: async () => false, stop: () => undefined
  })
}));
vi.mock("../changes/ProjectProvider.js", async (original) => {
  const actual = await original<typeof import("../changes/ProjectProvider.js")>();
  return { ...actual, useWaiting: () => ({ ...actual.useProject(), decisions: [] }) };
});
// A wide window; the rail and the preset picker, which read the server, are not this test's.
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => false }));
vi.mock("../presets/usePresets.js", async (original) => ({ ...(await original<typeof import("../presets/usePresets.js")>()), usePresets: () => ({ ref: null }) }));
vi.mock("../presets/PresetPicker.js", async (original) => ({ ...(await original<typeof import("../presets/PresetPicker.js")>()), PresetPicker: () => null }));
vi.mock("../threads/ThreadsRail.js", async (original) => ({ ...(await original<typeof import("../threads/ThreadsRail.js")>()), ThreadsRail: () => null }));

const connection = new StudioConnection("http://127.0.0.1:4190", undefined);

type KeyListener = (event: KeyboardEvent) => void;
let keyListeners = new Set<KeyListener>();
let host: ActionHost | undefined;

/** A page with no sheet open whose window hears keydown listeners, as useCancelKey adds them (a capture listener). */
function hearKeys(): void {
  keyListeners = new Set();
  vi.stubGlobal("window", {
    addEventListener: (type: string, listener: KeyListener) => { if (type === "keydown") keyListeners.add(listener); },
    removeEventListener: (type: string, listener: KeyListener) => { if (type === "keydown") keyListeners.delete(listener); }
  });
  vi.stubGlobal("document", { querySelector: () => null });
}

/** Presses ⌘. on the page; whether anything took it. */
function pressCancelKey(): boolean {
  let prevented = false;
  const event = {
    key: ".", code: "Period", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false,
    get defaultPrevented() { return prevented; }, preventDefault: () => { prevented = true; }
  };
  for (const listener of [...keyListeners]) listener(event as unknown as KeyboardEvent);
  return prevented;
}

const markup = (tree: ReactNode) => renderToStaticMarkup(createElement("div", {}, tree));

afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); held.view = undefined; });

describe("a turn waiting for your decision", () => {
  it("waiting turn offers Stop and Stop cancels the run", () => {
    hearKeys();
    const cancelled: string[] = [];
    // The composer the story mounts under its last turn (story/StoryColumn.tsx): its Cancel cancels that turn's run.
    const props: ComposerProps = {
      entryId: "review-gate", agent: "Review gate", schema: null, lastInput: undefined, phase: { kind: "waiting" },
      onSend: () => undefined, onCancel: () => { cancelled.push("run_waiting"); }, onContinue: () => undefined, busy: false, problem: undefined
    };
    host = new ActionHost(() => createElement(Composer, props));
    const html = markup(host.tree);
    expect(html).toContain('data-phase="waiting"');
    // The line still points at the card above; Stop is under it, at the bar's end.
    expect(html).toContain("Review gate is waiting for your decision above.");
    expect(html.indexOf("waiting for your decision above")).toBeLessThan(html.indexOf('data-testid="run-stop"'));
    const stop = controls(host.tree, "run-stop");
    expect(stop).toHaveLength(1);
    expect(stop[0]!.props).toMatchObject({ type: "button", className: "button", "data-variant": "secondary", title: "Stop this turn", children: "Stop" });
    // The decision card keeps the one filled button (calm rule 2), and there is nothing here to continue.
    expect(html).not.toContain('data-variant="primary"');
    expect(controls(host.tree, "run-action")).toHaveLength(0);
    click(host, "run-stop");
    expect(cancelled).toEqual(["run_waiting"]);
    // A cancel that did not go through says why in the bar's own problem line.
    const refused = renderToStaticMarkup(createElement(ComposerBar, {
      agent: "Review gate", phase: { kind: "waiting" }, onCancel: () => undefined, onContinue: () => undefined, busy: false, problem: "Run run_waiting is already done."
    }));
    expect(refused).toContain('data-testid="run-problem">Run run_waiting is already done.</p>');
    expect(refused).toContain('data-testid="run-stop"');
  });

  it("paused bar unchanged (Stop + Continue, ⌘. still only for paused)", () => {
    hearKeys();
    const onCancel = vi.fn(), onContinue = vi.fn();
    host = new ActionHost(() => createElement(ComposerBar, {
      agent: "Review gate", phase: { kind: "paused", before: "Review" }, onCancel, onContinue, busy: false, problem: undefined
    }));
    expect(markup(host.tree)).toContain('data-phase="paused"');
    const stop = controls(host.tree, "run-stop"), go = controls(host.tree, "run-action");
    expect(stop).toHaveLength(1);
    expect(stop[0]!.props).toMatchObject({ "data-variant": "secondary", title: "Stop this turn (⌘.)", children: "Stop" });
    expect(go).toHaveLength(1);
    expect(go[0]!.props).toMatchObject({ "data-variant": "primary", title: "Continue (⌘↵)", children: "Continue" });
    // ⌘. is the pause bar's Stop, wherever the cursor is; the buttons do what they say.
    expect(keyListeners.size).toBe(1);
    expect(pressCancelKey()).toBe(true);
    expect(onCancel).toHaveBeenCalledTimes(1);
    click(host, "run-stop");
    expect(onCancel).toHaveBeenCalledTimes(2);
    click(host, "run-action");
    expect(onContinue).toHaveBeenCalledTimes(1);
    host.unmount(); host = undefined;
    expect(keyListeners.size).toBe(0);

    // Waiting: Stop is the button alone. It names no key, and ⌘. does nothing there.
    const waitingCancel = vi.fn();
    host = new ActionHost(() => createElement(ComposerBar, {
      agent: "Review gate", phase: { kind: "waiting" }, onCancel: waitingCancel, onContinue, busy: false, problem: undefined
    }));
    expect(controls(host.tree, "run-stop")[0]?.props).toMatchObject({ title: "Stop this turn" });
    expect(markup(host.tree)).not.toContain("⌘");
    expect(keyListeners.size).toBe(0);
    expect(pressCancelKey()).toBe(false);
    expect(waitingCancel).not.toHaveBeenCalled();
  });

  it("waiting Omega Agents line says what Reject does", () => {
    held.view = {
      protocol: "studio-chat/1", threadId: "thread_1", entryId: "assistant", leaf: "run_W", transcriptHash: "sha256:0",
      transcript: [
        { role: "user", turn: "t1", text: "Tidy the release notes" },
        { role: "agent", turn: "t1", runId: "run_W", status: "waiting", text: "", error: null, toolCalls: [] }
      ],
      navigation: [{ choices: [], index: 0 }, { choices: [], index: 0 }],
      activeRunId: null
    };
    const html = renderToStaticMarkup(
      <ConnectionProvider connection={connection}>
        <ChatView route={{ kind: "thread", threadId: "thread_1", runId: "run_W", xray: 0 }} entryId="assistant" navigate={() => undefined} theme="light"
          onThreadChange={() => undefined} title="Assistant" runnable onGraph={() => undefined} appendOnly />
      </ConnectionProvider>
    );
    const line = /data-testid="chat-waiting">(.*?)<\/p>/.exec(html)?.[1]?.replace(/<[^>]+>/g, "");
    expect(line).toBe("Waiting for your decision on guarded calls. Approve or reject them to go on: Reject denies them and the agent carries on without them. Review request");
    expect(html).toContain('class="link-button">Review request</button>');
    // No Stop here: the server refuses to cancel a waiting Omega Agents run and asks for Reject instead.
    expect(html).not.toContain('data-testid="run-stop"');
    expect(html).not.toContain("guarded-call decision");
  });
});
