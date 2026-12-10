// @vitest-environment jsdom
// Subagents, round 4. A child with no end when its turn ended says "Still running when the turn ended", with its start
// and how long it had run by the turn's end; a child whose end the trace records shows that end. A turn whose spawn
// calls were not allowed says so on its chip ("2 subagents not started"), which opens the panel with the reason.
// Alt+S (app/useEntryKeys.ts) opens the shown turn's subagents from anywhere, the message box included; from the message box, one Shift+Tab
// reaches the latest reply's chip.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatMessage, StudioSubagent, StudioTraceNode } from "@omega/studio-protocol/client";

const held = vi.hoisted(() => ({ subagents: [] as unknown[], nodes: [] as unknown[] }));
const connection = vi.hoisted(() => ({
  get info() { return { capabilities: ["runs", "trace"] }; }, call: (work: (api: unknown) => Promise<unknown>) => work({ getRun: async () => ({ steps: [] }), send: async () => ({ calls: [] }) })
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@omega/studio-protocol/client", async (original) => ({
  ...(await original<typeof import("@omega/studio-protocol/client")>()),
  getRunTraceTree: vi.fn(async (_api: unknown, runId: string) => ({ runId, subagents: held.subagents, nodes: held.nodes }))
}));

const { SubagentsBody } = await import("./SubagentsView.js");
const { subagentStatusWords, subagentTookWords } = await import("./subagent-rows.js");
const { SubagentChip, subagentChipWords, useSubagentsShortcut } = await import("./subagent-chip.js");
const { ENTRY_SHORTCUTS, useEntryKeys, isSubagentsShortcut, SUBAGENTS_SHORTCUT } = await import("../app/useEntryKeys.js");
const { Transcript } = await import("../chat/Transcript.js");

const at = (ms: number) => new Date(Date.parse("2026-11-22T10:00:00.000Z") + ms).toISOString();
const NO_HANDLER = "Tool approval is required, but no approval handler is configured.";

function node(fields: Partial<StudioSubagent> & Pick<StudioSubagent, "id" | "status">): StudioSubagent {
  return {
    sessionId: fields.id, parentSessionId: null, task: "Review diff A", profileName: "Code reviewer", runtime: "shell", startedAt: at(0), endedAt: null,
    durationMs: null, exitCode: null, code: null, message: null, childRunId: null, children: [], outputPreview: null, outputRecorded: false,
    startedByTool: true, ...fields
  };
}

function rejected(callId: string): StudioTraceNode {
  const error = JSON.stringify({ approval: "rejected", reason: NO_HANDLER });
  return {
    kind: "tool", id: `tool:${callId}`, parentId: "step:lead:1", nodeId: "lead", occurrence: 1, status: "not-run", startedAt: null, endedAt: null, offsetMs: null,
    durationMs: null,
    call: { callId, toolName: "subagent_session_start", source: "model", tag: null, status: "not-run", startedAt: null, durationMs: null, progress: [], error, arguments: null }
  };
}

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
  held.subagents = []; held.nodes = [];
});

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(element); });
  await act(async () => { await Promise.resolve(); });
  return host;
}

function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
}

describe("K2: a child still running when the turn ended", () => {
  const outlived = node({ id: "s_1", status: "interrupted" });

  it("says so, not \"No end recorded\", with how long it had run by the turn's end", () => {
    expect(subagentStatusWords(outlived)).toBe("Still running when the turn ended");
    expect(subagentTookWords(outlived, at(4_200))).toBe("4.2 s by the turn's end");
    expect(subagentTookWords(outlived, null)).toBe("time unknown");
    expect(subagentTookWords(node({ id: "s_2", status: "interrupted", startedAt: null }), at(4_200))).toBe("time unknown");
  });

  it("the row and its detail show the start, and the time it had run when the turn ended", async () => {
    const html = new DOMParser().parseFromString(renderToStaticMarkup(<SubagentsBody loaded={{ state: "ready", subagents: [outlived], turnEndedAt: at(4_200) }} entryId="lead" />), "text/html").body.textContent ?? "";
    expect(html).toContain("Still running when the turn ended");
    expect(html).toContain("4.2 s by the turn's end");
    expect(html).not.toContain("No end recorded");
    const page = await mount(<SubagentsBody loaded={{ state: "ready", subagents: [outlived], turnEndedAt: at(4_200) }} entryId="lead" runId="run_1" focus="s_1" />);
    const facts = Object.fromEntries([...page.querySelectorAll(".subagent-fact")].map((fact) => [fact.querySelector("dt")!.textContent, fact.querySelector("dd")!.textContent]));
    expect(facts["Status"]).toBe("Still running when the turn ended");
    expect(facts["Started"]).not.toBe("No start recorded");
    expect(facts["Ended"]).toMatch(/^No end recorded; the turn ended at /);
    expect(facts["Took"]).toBe("4.2 s by the turn's end");
  });

  it("a child whose end the trace records shows that end, not the turn's", async () => {
    const ended = node({ id: "s_3", status: "finished", endedAt: at(9_000), durationMs: 9_000, exitCode: 0 });
    const page = await mount(<SubagentsBody loaded={{ state: "ready", subagents: [ended], turnEndedAt: at(4_200) }} entryId="lead" runId="run_1" focus="s_3" />);
    const detail = page.querySelector('[data-testid="subagent-detail"]')!.textContent ?? "";
    expect(detail).toContain("9.0 s");
    expect(detail).not.toContain("by the turn's end");
    expect(detail).not.toContain("No end");
  });
});

describe("K3: spawn calls that were not allowed, on the turn's chip", () => {
  it("words", () => {
    expect(subagentChipWords({ total: 0, refused: 0, notStarted: 2 })).toBe("2 subagents not started");
    expect(subagentChipWords({ total: 0, refused: 0, notStarted: 1 })).toBe("1 subagent not started");
    expect(subagentChipWords({ total: 3, refused: 1, notStarted: 2 })).toBe("3 subagents · 1 refused · 2 not started");
    expect(subagentChipWords({ total: 3, refused: 0, notStarted: 0 })).toBe("3 subagents");
    expect(subagentChipWords({ total: 4, refused: 1 })).toBe("4 subagents · 1 refused");
  });

  it("a turn that started none but had two spawn calls refused shows \"2 subagents not started\", which opens the panel", async () => {
    held.nodes = [rejected("c1"), rejected("c2")];
    const opened: string[] = [];
    const page = await mount(<SubagentChip runId="run_7" status="succeeded" onOpen={(runId) => opened.push(runId)} />);
    const chip = page.querySelector<HTMLButtonElement>('[data-testid="subagent-chip"]');
    expect(chip).not.toBeNull();
    expect(chip!.textContent).toBe("2 subagents not started");
    expect(chip!.dataset["notStarted"]).toBe("true");
    await act(async () => { chip!.click(); });
    expect(opened).toEqual(["run_7"]);
  });

  it("a turn with neither shows no chip", async () => {
    held.nodes = [];
    const page = await mount(<SubagentChip runId="run_7" status="succeeded" onOpen={() => undefined} />);
    expect(page.querySelector('[data-testid="subagent-chip"]')).toBeNull();
  });
});

describe("K4: the keyboard", () => {
  it("Alt+S is the subagents shortcut, by key position (Option+S types ß on a Mac), not with Ctrl, Meta or Shift", () => {
    expect(SUBAGENTS_SHORTCUT).toBe("Alt+S");
    expect(typeof isSubagentsShortcut).toBe("function");
    // Each press carries the typed character too, to show the shortcut ignores it.
    const typed = (event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "code" | "key">): boolean => isSubagentsShortcut(event);
    expect(typed({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: "KeyS", key: "ß" })).toBe(true);
    expect(typed({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, code: "KeyS", key: "s" })).toBe(true);
    expect(typed({ altKey: true, ctrlKey: true, metaKey: false, shiftKey: false, code: "KeyS", key: "ś" })).toBe(false);
    expect(typed({ altKey: true, ctrlKey: false, metaKey: true, shiftKey: false, code: "KeyS", key: "s" })).toBe(false);
    expect(typed({ altKey: true, ctrlKey: false, metaKey: false, shiftKey: true, code: "KeyS", key: "S" })).toBe(false);
    expect(typed({ altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, code: "KeyS", key: "s" })).toBe(false);
  });

  it("Chat: Alt+S in the message box opens the shown turn's subagents (one key press), and types nothing", async () => {
    expect(typeof useSubagentsShortcut).toBe("function");
    const opened: number[] = [];
    function Page() {
      useSubagentsShortcut(() => opened.push(1));
      return <textarea data-testid="box" />;
    }
    const page = await mount(<Page />);
    const box = page.querySelector("textarea")!;
    box.focus();
    const event = press(box, { key: "ß", code: "KeyS", altKey: true });
    expect(opened).toEqual([1]);
    expect(event.defaultPrevented).toBe(true);
    press(box, { key: "s", code: "KeyS" });
    expect(opened).toEqual([1]);
  });

  it("Chat: with no turn shown, Alt+S does nothing and lets the key through", async () => {
    expect(typeof useSubagentsShortcut).toBe("function");
    function Page() {
      useSubagentsShortcut(undefined);
      return <textarea />;
    }
    const page = await mount(<Page />);
    const event = press(page.querySelector("textarea")!, { key: "ß", code: "KeyS", altKey: true });
    expect(event.defaultPrevented).toBe(false);
  });

  it("Graph: Alt+S opens the subagents, from the message box too, and the shortcuts list names it", async () => {
    const opened: number[] = [];
    const noop = () => undefined;
    function Page() {
      useEntryKeys({ primary: noop, cancel: noop, step: noop, node: noop, openNode: noop, fit: noop, escape: noop, help: noop, subagents: () => opened.push(1) });
      return <textarea />;
    }
    const page = await mount(<Page />);
    const box = page.querySelector("textarea")!;
    box.focus();
    press(box, { key: "ß", code: "KeyS", altKey: true });
    expect(opened).toEqual([1]);
    expect(ENTRY_SHORTCUTS).toContainEqual(["Alt+S", "Subagents of the turn shown"]);
  });

  it("from the message box, one Shift+Tab reaches the latest reply's chip", async () => {
    held.subagents = [node({ id: "s_1", status: "finished", endedAt: at(1_000), durationMs: 1_000 })];
    const messages: StudioChatMessage[] = [
      { role: "user", turn: "t1", text: "Review it", images: [] } as unknown as StudioChatMessage,
      { role: "agent", turn: "t1", runId: "run_1", status: "succeeded", text: "Done.", error: null, toolCalls: [] }
    ];
    const page = await mount(
      <>
        <Transcript messages={messages} navigation={[]} title="Lead" loading={false} showTools={false} actions onChoose={() => undefined}
          onEdit={() => undefined} onRetry={() => undefined} onSubagents={() => undefined} />
        <textarea data-testid="box" />
      </>
    );
    const stops = [...page.querySelectorAll<HTMLElement>("button, a[href], textarea, input, select, [tabindex]")]
      .filter((element) => element.tabIndex >= 0 && !(element as HTMLButtonElement).disabled);
    const box = stops.findIndex((element) => element.dataset["testid"] === "box");
    expect(stops[box - 1]?.dataset["testid"]).toBe("subagent-chip");
  });
});
