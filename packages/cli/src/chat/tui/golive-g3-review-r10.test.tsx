import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@omega/core";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createTuiTurnQueue } from "./turn-queue.js";
import { bindLiveTaskTreeTodoSource, createLiveTaskTreeTodoReader, readLiveTaskTreeTodo } from "./todo-feed.js";
import { foldSocietyTree } from "../../society/fold-tree.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
const homes: string[] = [];
afterEach(() => { cleanup(); for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
const STATUS: TuiStatus = { model: "fixture", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
const pause = (ms = 160): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
function burst(stdin: { write(text: string): void }, text: string): void { for (const ch of text) stdin.write(ch); }
function draft(frame: string): string {
  const lines = frame.split("\n"); let start = -1;
  for (let i = 0; i < lines.length; i++) if (lines[i]?.startsWith("╭")) start = i;
  if (start < 0) return "";
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("╰")) break;
    const inner = line.replace(/^│/, "").replace(/│\s*$/, "");
    out.push((out.length === 0 ? inner.replace(/^ › /, "") : inner.replace(/^ {3}/, "")).replace(/▍/g, "").trimEnd());
  }
  const text = out.join("\n").replace(/\n+$/, "");
  return ["type a task, or /help", "working…"].some(p => text.startsWith(p)) ? "" : text;
}
function fixture() {
  let handlers!: TuiEventHandlers;
  const submit = vi.fn(); const stop = vi.fn(); const dispatchSlash = vi.fn();
  const controller: ChatTuiController = {
    start(h) { handlers = h; h.onStatus({ busy: false, statusLabel: "ready" }); h.onModelOptions([]); },
    submit, stop, dispatchSlash, interrupt: vi.fn(), resolveApproval(id) { handlers.onApprovalResolved?.(id); },
  };
  Object.assign(controller, { turnQueue: createTuiTurnQueue() });
  return { controller, submit, stop, h: () => handlers };
}
const KEPT = "kept prose";
const BIG = Array.from({ length: 20 }, (_, i) => `retained payload ${i}`).join("\n");
const CLIP = Array.from({ length: 22 }, (_, i) => `clipboard payload ${i}`).join("\n");
async function retain(ui: ReturnType<typeof render>, f: ReturnType<typeof fixture>, source: "card" | "wizard", collapsed = false): Promise<void> {
  await pause();
  if (collapsed) { ui.stdin.write(BIG); await pause(); }
  if (source === "card") {
    f.h().onApproval({ id: "delete", command: "delete fixture.txt", risk: "delete", kind: "file_delete", allowedDecisions: ["once", "deny"] });
    await pause();
  }
  ui.stdin.write(KEPT); await pause(); ui.stdin.write("\x1b"); await pause(350);
  expect(draft(ui.lastFrame() ?? "")).toContain(KEPT);
}
function durableHome() {
  const home = mkdtempSync(path.join(tmpdir(), "omega-g3-r10-")); homes.push(home);
  return { home, env: { OMEGA_HOME: path.join(home, "omega-home") } as NodeJS.ProcessEnv };
}
function saved(home: string): string { return readFileSync(path.join(home, "omega-home", "chat-input-history.jsonl"), "utf8"); }

describe("G3 r10 authoritative composer lifetime", () => {
  it.each(["card", "wizard"] as const)("G3-USER-001 G3-SAFETY-01: %s draft survives slash cancellation, idle exit and durable recall", async source => {
    const f = fixture(); const { home, env } = durableHome();
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} onboarding={source === "wizard"} workspaceRoot={home} env={env} detectReusableLogins={() => []} />);
    await retain(ui, f, source);
    burst(ui.stdin, "/sta"); await pause();
    ui.stdin.write("\x03"); await pause();
    expect(draft(ui.lastFrame() ?? "")).toBe("");
    ui.stdin.write("\x03"); await pause(60); ui.stdin.write("\x03"); await pause();
    expect(f.stop).toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
    expect(saved(home)).toContain(KEPT); expect(saved(home)).toContain("/sta");
    ui.unmount();
    const reopened = render(<ChatApp controller={fixture().controller} initialStatus={STATUS} columns={100} workspaceRoot={home} env={env} detectReusableLogins={() => []} />);
    await pause(); reopened.stdin.write("\x1b[A"); await pause();
    expect(draft(reopened.lastFrame() ?? "")).toContain(KEPT);
  });

  it.each(["/exit", "/quit"])("G3-USER-001 G3-SAFETY-01: %s preserves retained collapsed payloads", async command => {
    const f = fixture(); const { home, env } = durableHome();
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} workspaceRoot={home} env={env} detectReusableLogins={() => []} />);
    await retain(ui, f, "card", true);
    burst(ui.stdin, command); ui.stdin.write("\r"); await pause();
    expect(f.stop).toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
    expect(saved(home)).toContain(KEPT); expect(saved(home)).toContain("retained payload 19");
    expect(saved(home)).not.toContain("[pasted 20 lines");
  });

  it("G3-SAFETY-01: keyboard exit from a busy slash draft preserves both parts and collapsed payloads", async () => {
    const f = fixture(); const { home, env } = durableHome();
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} workspaceRoot={home} env={env} detectReusableLogins={() => []} />);
    await retain(ui, f, "card", true); burst(ui.stdin, "/sta"); await pause();
    f.h().onStatus({ busy: true, statusLabel: "agent working" }); await pause();
    ui.stdin.write("\x03"); await pause(60); ui.stdin.write("\x03"); await pause();
    expect(f.stop).toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
    expect(saved(home)).toContain(KEPT); expect(saved(home)).toContain("/sta"); expect(saved(home)).toContain("retained payload 19");
  });

  it("G3-SAFETY-01: idle cancellation expands held paste tokens into durable history", async () => {
    const f = fixture(); const { home, env } = durableHome();
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} workspaceRoot={home} env={env} detectReusableLogins={() => []} />);
    await retain(ui, f, "card", true); burst(ui.stdin, "/sta"); await pause();
    ui.stdin.write("\x03"); await pause(); ui.stdin.write("\x03"); await pause(60); ui.stdin.write("\x03"); await pause();
    expect(f.stop).toHaveBeenCalled(); expect(saved(home)).toContain("retained payload 19"); expect(saved(home)).toContain(KEPT);
  });

  it.each([
    ["sync", "text"], ["async", "text"], ["sync", "image"], ["async", "image"], ["sync", "collapsed"], ["async", "collapsed"],
  ] as const)("G3-SAFETY-02: %s /paste %s merges retained and newly staged content", async (timing, kind) => {
    const f = fixture(); const { home, env } = durableHome();
    const content = kind === "image" ? { kind: "image" as const, path: "/tmp/g3-fixture-image.png" } : { kind: "text" as const, text: kind === "collapsed" ? CLIP : "fresh clipboard text" };
    const readClipboard = vi.fn(() => timing === "async" ? Promise.resolve(content) : content);
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} workspaceRoot={home} env={env} readClipboard={readClipboard} detectReusableLogins={() => []} />);
    await retain(ui, f, "card", true);
    burst(ui.stdin, "/paste"); ui.stdin.write("\r"); await pause();
    const prompt = draft(ui.lastFrame() ?? "");
    expect(readClipboard).toHaveBeenCalledOnce(); expect(f.submit).not.toHaveBeenCalled();
    expect(prompt).toContain(KEPT); expect(prompt).toContain("pasted 20 lines");
    expect(prompt).toContain(kind === "image" ? "g3-fixture-image.png" : kind === "collapsed" ? "pasted 22 lines" : "fresh clipboard text");
    ui.stdin.write("\x03"); await pause();
    expect(saved(home)).toContain("retained payload 19");
    expect(saved(home)).toContain(kind === "image" ? "g3-fixture-image.png" : kind === "collapsed" ? "clipboard payload 21" : "fresh clipboard text");
    expect(saved(home)).not.toContain("[pasted 20 lines"); expect(saved(home)).not.toContain("[pasted 22 lines");
  });
});

type Lane = { id: string; status: string; origin?: { source: string; rootTask: string; node: { id: string } } };
function background(f: ReturnType<typeof fixture>, status = "done") {
  const receipt: JsonObject = { ok: true, protocol: "omega-chat-task-dispatch/v0", planProtocol: "omega-chat-task-plan/v0", mode: "tree", task: "old background",
    nodes: [{ id: "old", title: "old background", objective: "old", role: "researcher", lane: "researcher", dependsOn: [], successCriteria: [], expectedEvidence: [] }],
    started: [{ nodeId: "old", taskId: "bg-old", status: "running" }], failed: [], deferred: [] };
  let record = { id: "dispatch-old", receipt }; let lanes: Lane[] = [{ id: "bg-old", status }];
  const read = createLiveTaskTreeTodoReader(() => record, () => lanes);
  bindLiveTaskTreeTodoSource(f.controller, read);
  return { read, next() { record = { id: "dispatch-new", receipt: { ...receipt, started: [{ nodeId: "old", taskId: "bg-new", status: "running" }] } }; lanes = [{ id: "bg-new", status: "running" }]; } };
}
const currentTree = (done = false) => foldSocietyTree([
  { kind: "plan", nodeId: "root", title: "current society" },
  { kind: "plan", nodeId: "new", parentId: "root", title: "current society step" },
  ...(done ? [{ kind: "agent.start" as const, nodeId: "new", agentId: "worker", label: "fixture" }, { kind: "agent.end" as const, nodeId: "new", agentId: "worker", ok: true }] : []),
]);
const panel = (ui: ReturnType<typeof render>) => (ui.lastFrame() ?? "").split("\n").filter(line => line.includes("▾ plan")).join("\n");
async function archive(ui: ReturnType<typeof render>, f: ReturnType<typeof fixture>) {
  await pause(); f.h().onStatus({ busy: true }); await pause();
  expect(panel(ui)).toContain("old background");
  f.h().onStatus({ busy: false, settledTurn: true }); await pause();
  expect(panel(ui)).toBe(""); expect(ui.lastFrame()).toContain("▸ plan");
}

describe("G3 r10 checklist ownership and retirement", () => {
  it("G3-SAFETY-03: archive retires the reader generation, not only the painted panel", async () => {
    const f = fixture(); const feed = background(f);
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} />);
    await archive(ui, f);
    expect(readLiveTaskTreeTodo(f.controller)).toBeUndefined();
    feed.next(); expect(readLiveTaskTreeTodo(f.controller)?.steps[0]?.state).toBe("running");
  });
  it("G3-SAFETY-03: archive then unrelated turn cannot resurrect old background work", async () => {
    const f = fixture(); background(f);
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} />);
    await archive(ui, f); f.h().onStatus({ busy: true, inputTokens: 17 }); await pause();
    expect(panel(ui)).toBe("");
  });
  it("G3-SAFETY-03 G3-USER-002: archive then society plan survives token and settlement status", async () => {
    const f = fixture(); background(f);
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} />);
    await archive(ui, f);
    f.h().onStatus({ busy: true }); f.h().onSocietyTree?.(currentTree()); f.h().onStatus({ inputTokens: 21 }); await pause();
    expect(panel(ui)).toContain("current society step"); expect(panel(ui)).not.toContain("old background");
    f.h().onSocietyTree?.(currentTree(true)); f.h().onStatus({ outputTokens: 23 }); await pause();
    expect(panel(ui)).toContain("plan 1/1"); expect(panel(ui)).toContain("current society step");
    f.h().onStatus({ busy: false, settledTurn: true }); await pause();
    expect(panel(ui)).toBe(""); expect(ui.lastFrame()).toContain("current society step");
  });
  it("G3-USER-002: active background does not overwrite the foreground society plan", async () => {
    const f = fixture(); background(f, "running");
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} />);
    await pause(); f.h().onStatus({ busy: true }); f.h().onSocietyTree?.(currentTree()); f.h().onStatus({ inputTokens: 19 }); await pause();
    expect(panel(ui)).toContain("current society step"); expect(panel(ui)).not.toContain("old background");
  });
  it("G3-SAFETY-03 positive control: active background survives its dispatching turn", async () => {
    const f = fixture(); background(f, "running");
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} />);
    await pause(); f.h().onStatus({ busy: true }); await pause();
    f.h().onStatus({ busy: false, settledTurn: true }); await pause();
    f.h().onStatus({ inputTokens: 7 }); await pause();
    expect(panel(ui)).toContain("old background"); expect(panel(ui)).toContain("plan 0/1");
    expect(readLiveTaskTreeTodo(f.controller)).toBeDefined();
  });
});

describe("an interrupted team turn's plan", () => {
  it("shows the stopped step as cancelled, not still running, and archives it that way", async () => {
    const f = fixture();
    const ui = render(<ChatApp controller={f.controller} initialStatus={STATUS} columns={100} />);
    await pause(); f.h().onStatus({ busy: true }); f.h().onSocietyTree?.(foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "current society" },
      { kind: "plan", nodeId: "new", parentId: "root", title: "current society step" },
      { kind: "agent.start", nodeId: "new", agentId: "worker", label: "fixture" },
    ])); await pause();
    expect(panel(ui)).toContain("⟳ current society step");
    f.h().onStatus({ busy: false, statusLabel: "interrupted", interrupted: true }); await pause();
    expect(panel(ui)).not.toContain("⟳");
    expect(panel(ui)).toContain("⊘ current society step");
    f.h().onStatus({ busy: true }); await pause();
    f.h().onStatus({ busy: false, settledTurn: true }); await pause();
    expect(ui.lastFrame()).toContain("▸ plan 0/1 · ⊘ current society step");
  });
});
