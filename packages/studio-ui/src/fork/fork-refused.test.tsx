// @vitest-environment jsdom
// A fork or a replay starts a run (POST /studio/v1/runs/{runId}/fork, its Preview the same request with ?dryRun=1): a caller whose
// list refuses running finds a node's "Edit output and fork" and "Replay from here" (in the panel and in a step's menu) and a
// step's "Replay from here" and "Edit <node>" off in the one refused look (aria-disabled, the run ability's sentence from
// caller-may.ts as their title, described by one visible line per fork entry that says it once), and a click opens no fork panel,
// so no Preview is asked. An editor finds them on, as before. Real components on a connection whose info names the caller;
// deterministic component interactions in jsdom, not browser evidence.
import type { StudioCaller, StudioCheckpoint, StudioGraphDocument, StudioInfo, StudioRunView } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { runFromView } from "../run/run-model.js";
import { NodeForkActions, StepForkActions } from "./ForkActions.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads", "fork"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller
});
const vera: StudioCaller = { name: "Vera Viewer", kind: "user", may: [] };
const ada: StudioCaller = { name: "Ada Editor", kind: "user", may: ["run", "runs:create", "threads:create"] };
const REASON = CALLER_REFUSED_REASON.run;
const CONTROLS = ["node-fork-edit", "node-fork-replay", "step-fork-replay", "step-fork-edit"] as const;

const at = (second: number) => new Date(Date.parse("2026-10-31T10:00:00.000Z") + second * 1000).toISOString();
const cp = (id: string, superstep: number, next: readonly string[]): StudioCheckpoint => ({
  id, phase: "after_superstep", superstep, createdAt: at(superstep + 0.6), completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [...next], state: { at: id }
});
const graph = { nodes: [{ id: "input", kind: "input", label: null }, { id: "draft", kind: "agent", label: "Draft reply" }], edges: [] } as unknown as StudioGraphDocument;
const view = {
  id: "run_1", status: "succeeded", threadId: null,
  checkpoints: [cp("c0", 0, ["draft"]), cp("c1", 1, [])],
  steps: [
    { nodeId: "input", kind: "input", status: "succeeded", superstep: 0, startedAt: at(0), endedAt: at(0.5), input: { message: "Where is my order?" } },
    { nodeId: "draft", kind: "agent", status: "succeeded", superstep: 1, startedAt: at(1), endedAt: at(1.5), input: null, output: "It arrives Thursday." }
  ]
} as unknown as StudioRunView;
const run = runFromView(view);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); });

async function show(caller: StudioCaller): Promise<{ page: HTMLElement; openFork: ReturnType<typeof vi.fn>; calls: ReturnType<typeof vi.fn> }> {
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  // Every request (the drift read, a Preview) is recorded and never answered.
  const calls = vi.fn(() => new Promise<never>(() => undefined));
  vi.spyOn(connection, "call").mockImplementation(calls as never);
  const openFork = vi.fn();
  closeMenu = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <section data-testid="node-panel"><NodeForkActions run={run} graph={graph} readOnly={false} openFork={openFork} nodeId="draft" /></section>
    {/* As StepMenu's children wrapper: a click inside closes the menu. */}
    <div role="menu" data-testid="step-menu" onClick={closeMenu}><NodeForkActions run={run} graph={graph} readOnly={false} openFork={openFork} nodeId="draft" edit={false} menu /></div>
    <section data-testid="step-panel"><StepForkActions run={run} graph={graph} readOnly={false} openFork={openFork} index={1} /></section>
  </ConnectionProvider>));
  return { page: host, openFork, calls };
}

let closeMenu = vi.fn();

const off = (control: HTMLElement) => (control as HTMLButtonElement).disabled || control.getAttribute("aria-disabled") === "true";
const previews = (calls: ReturnType<typeof vi.fn>) => calls.mock.calls.filter((call) => String(call[0]).includes("previewFork") || String(call[0]).includes("fork"));

describe("a caller whose list refuses running is offered no fork or replay", () => {
  it("finds each fork and replay control off with the run ability's one reason, said once beside it", async () => {
    const { page } = await show(vera);
    for (const testId of CONTROLS) {
      const found = [...page.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];
      expect(found.length, testId).toBeGreaterThan(0);
      for (const control of found) {
        expect(off(control), testId).toBe(true);
        expect(control.getAttribute("title"), testId).toBe(REASON);
        const line = document.getElementById(control.getAttribute("aria-describedby") ?? "");
        expect(line?.textContent, `${testId} points at the reason`).toBe(REASON);
        expect(line?.matches(".sr-only, [hidden]"), `${testId}: the reason shows`).toBe(false);
      }
    }
    // One line per fork entry: each entry says the reason once.
    for (const entry of page.querySelectorAll('[data-testid="node-fork-actions"], [data-testid="step-fork-actions"]')) {
      expect(entry.textContent!.split(REASON).length - 1).toBe(1);
    }
  });

  it("opens no fork panel and asks no Preview when one is clicked", async () => {
    const { page, openFork, calls } = await show(vera);
    for (const testId of CONTROLS) {
      for (const control of page.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)) await act(async () => { control.click(); });
    }
    expect(openFork).not.toHaveBeenCalled();
    expect(previews(calls)).toEqual([]);
  });

  it("keeps a step's menu open when its refused Replay from here or the reason beside it is clicked, so the reason stays in view", async () => {
    const { page } = await show(vera);
    const menu = page.querySelector<HTMLElement>('[data-testid="step-menu"]')!;
    await act(async () => { menu.querySelector<HTMLElement>('[data-testid="node-fork-replay"]')!.click(); });
    await act(async () => { menu.querySelector<HTMLElement>('[data-testid="fork-refused"]')!.click(); });
    expect(closeMenu).not.toHaveBeenCalled();
  });

  it("an editor finds them on, with no reason, and a click opens the fork", async () => {
    const { page, openFork } = await show(ada);
    for (const testId of CONTROLS) {
      const found = [...page.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];
      expect(found.length, testId).toBeGreaterThan(0);
      for (const control of found) {
        expect(off(control), testId).toBe(false);
        expect(control.getAttribute("title"), testId).not.toBe(REASON);
        expect(control.hasAttribute("aria-describedby"), testId).toBe(false);
      }
    }
    expect(page.textContent).not.toContain(REASON);
    await act(async () => { page.querySelector<HTMLElement>('[data-testid="step-fork-replay"]')!.click(); });
    expect(openFork).toHaveBeenCalledWith(1, undefined);
    // An editor's pick closes the step's menu, as before.
    await act(async () => { page.querySelector<HTMLElement>('[data-testid="step-menu"] [data-testid="node-fork-replay"]')!.click(); });
    expect(closeMenu).toHaveBeenCalled();
  });
});
