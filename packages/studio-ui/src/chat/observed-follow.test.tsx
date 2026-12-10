// KI AG-2: a change made elsewhere must change the Observed view's React key, not just re-render it.
// Inspect ChatScreen's actual element under SSR; effects and the run stream itself are exercised by the e2e.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioChangeRun, StudioProjectState } from "@omega/studio-protocol/client";
import { OmegaAgentObserved } from "@omega/studio-adapter-omega-agents/browser";
import { ChatScreen } from "./ChatScreen.js";

const held = vi.hoisted(() => ({
  project: { runs: {}, threads: {}, interrupts: {} } as StudioProjectState,
  version: 0,
  live: true
}));

vi.mock("../app/hooks.js", async (original) => ({
  ...await original<typeof import("../app/hooks.js")>(),
  useLoad: () => ({ state: "ready", value: { kind: "omega-agent", label: "Guarded helper", runnable: true } })
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection: { api: {} } })
}));
vi.mock("../changes/ProjectProvider.js", async (original) => ({
  ...await original<typeof import("../changes/ProjectProvider.js")>(),
  useProject: () => held
}));

const run = (id: string, patch: Partial<StudioChangeRun> = {}): StudioChangeRun => ({
  id, threadId: "thread_1", entryId: "guarded", status: "waiting", attempt: 1, toolCallWaiting: false,
  lastCheckpointId: "cp1", updatedAt: "2026-10-31T10:00:00.000Z", ...patch
});

function changeRun(id: string, patch: Partial<StudioChangeRun>): void {
  held.project = { ...held.project, runs: { ...held.project.runs, [id]: { ...(held.project.runs[id] ?? run(id)), ...patch } } };
  held.version += 1;
}

function keys(runId: string | undefined = "run_1", decideHere = false): readonly (string | null)[] {
  const seen: (string | null)[] = [];
  function Probe(): null {
    // Keep ChatScreen's hooks in React's render, but do not mount its child or start any effects.
    const shown = ChatScreen({ entryId: "guarded", route: { kind: "entry", entryId: "guarded", runId, xray: 0, view: "graph" },
      navigate: () => undefined, theme: "light", onThreadChange: () => undefined });
    expect(shown.type).toBe(OmegaAgentObserved);
    seen.push(shown.key);
    if (decideHere && seen.length === 1) {
      // A render-phase update lets SSR exercise the unchanged local decisionRevision callback without a DOM.
      const decision = shown.props.decision as ReactElement<{ onRunChanged(): void }>;
      decision.props.onRunChanged();
    }
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return seen;
}

beforeEach(() => {
  held.project = { runs: { run_1: run("run_1") }, threads: {}, interrupts: {} };
  held.version = 0;
  held.live = true;
});

describe("Observed execution follows project changes", () => {
  it.each(["running", "succeeded", "failed", "cancelled"] as const)("re-follows when the shown run changes from waiting to %s", (status) => {
    const waiting = keys()[0];
    changeRun("run_1", { status });
    expect(keys()[0]).not.toBe(waiting);
  });

  it("re-follows a new attempt even when the status is unchanged (a fast resume that waits again)", () => {
    const waiting = keys()[0];
    changeRun("run_1", { attempt: 2 });
    expect(keys()[0]).not.toBe(waiting);
  });

  it.each(["waiting", "running", "succeeded", "failed", "cancelled"] as const)("does not re-follow %s on equivalent snapshots, metadata or other runs' changes", (status) => {
    changeRun("run_1", { status });
    const before = keys()[0];
    changeRun("run_1", {});
    expect(keys()[0]).toBe(before);
    changeRun("run_1", { updatedAt: "2026-10-31T10:00:01.000Z", lastCheckpointId: "cp2", toolCallWaiting: true });
    expect(keys()[0]).toBe(before);
    changeRun("run_other", { status: "running", attempt: 2 });
    held.live = false;
    expect(keys()[0]).toBe(before);
    changeRun("run_other", { status: "succeeded" });
    held.live = true;
    expect(keys()[0]).toBe(before);
  });

  it.each([["queued", "running"], ["running", "succeeded"], ["running", "failed"], ["running", "cancelled"]] as const)(
    "keeps the open stream of a live run: %s to %s does not re-mount (no scroll jump, no dropped only-subscriber)", (from, to) => {
      changeRun("run_1", { status: from, attempt: 0 });
      const before = keys()[0];
      changeRun("run_1", { status: to, attempt: 1 });
      expect(keys()[0]).toBe(before);
    });

  it("does not re-mount when a running run first arrives in the project snapshot", () => {
    held.project = { runs: {}, threads: {}, interrupts: {} };
    const unknown = keys()[0];
    changeRun("run_1", { status: "running" });
    expect(keys()[0]).toBe(unknown);
  });

  it("keeps run identity in the key even when two runs have the same status and attempt", () => {
    changeRun("run_other", {});
    expect(keys("run_other")[0]).not.toBe(keys("run_1")[0]);
  });

  it("re-follows once when a run first arrives in the project snapshot", () => {
    held.project = { runs: {}, threads: {}, interrupts: {} };
    const unknown = keys()[0];
    expect(keys()[0]).toBe(unknown);
    changeRun("run_1", {});
    const known = keys()[0];
    expect(known).not.toBe(unknown);
    expect(keys()[0]).toBe(known);
  });

  it("still re-mounts after an in-page decision without needing a project change", () => {
    const seen = keys("run_1", true);
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toBe(seen[0]);
  });
});
