// @vitest-environment jsdom
// A run a rollback deleted is gone in its own words: the server's 404 carries `rolledBack`, `rolledBackAt` and the
// thread it was on, and useRun keeps them, so the page can say when and link the fork that came from it. A run the
// server never knew is "not-found" as before. Deterministic hook test against a fake connection; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClientError } from "@omega/studio-protocol/client";
import type { RunControls } from "./useRun.js";

const f = vi.hoisted(() => ({ refusal: undefined as unknown }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = {
    call: async () => { throw f.refusal; },
    report: () => undefined,
    api: { streamRun: () => ({ done: new Promise(() => undefined) }) }
  };
  const value = { connection, epoch: 1, gate: { kind: "ready" } };
  return { useConnection: () => value };
});
vi.mock("../changes/ProjectProvider.js", () => {
  const value = { project: { threads: {}, runs: {} }, removedRuns: new Set<string>(), ready: true, failure: undefined };
  return { useProject: () => value };
});

vi.setConfig({ testTimeout: 30_000 });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; });

async function controlsFor(runId: string): Promise<RunControls> {
  const { useRun } = await import("./useRun.js");
  let seen: RunControls | undefined;
  const Probe = () => { seen = useRun("support", runId, () => undefined); return null; };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<Probe />));
  for (let turn = 0; turn < 5; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return seen!;
}

describe("a run that is gone", () => {
  it("is rolled back, with when and on which thread, when the server's 404 says so", async () => {
    f.refusal = new StudioClientError(404, "not_found", "Run run_gone was rolled back", {
      runId: "run_gone", rolledBack: true, rolledBackAt: "2026-11-28T11:05:00.000Z", threadId: "thread_1"
    });
    const run = await controlsFor("run_gone");
    expect(run.gone).toBe("rolled-back");
    expect(run.goneAt).toBe("2026-11-28T11:05:00.000Z");
    expect(run.goneThreadId).toBe("thread_1");
    expect(run.model).toBeUndefined();
    expect(run.problem).toBeUndefined();
  });

  it("is not found when the 404 carries no rollback", async () => {
    f.refusal = new StudioClientError(404, "not_found", "Run run_x not found");
    const run = await controlsFor("run_x");
    expect(run.gone).toBe("not-found");
    expect(run.goneAt).toBeUndefined();
  });
});
