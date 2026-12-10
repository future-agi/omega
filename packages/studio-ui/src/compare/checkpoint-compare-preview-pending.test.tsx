// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { checkpointCompareDrawer } from "./CheckpointCompare.js";

const session = vi.hoisted(() => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => session }));

const Drawer = checkpointCompareDrawer.Drawer;
afterEach(() => vi.unstubAllGlobals());

it("drains the pending preview reads once each when a run pick changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "#/e/entry");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const runs = Array.from({ length: 9 }, (_, index) => ({ id: `run-${index}`, threadId: null }));
  const reads: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const api = {
    checkpoints: async () => ({ items: [] }),
    getRun: async () => undefined,
    listRuns: async () => ({ runs, nextOffset: null }),
    send: async (_method: string, path: string) => {
      const id = path.split("/").at(-1)!.split("?")[0]!;
      reads.push(id);
      await held;
      return { request: { input: { message: `Input for ${id}` } } };
    }
  };
  session.connection.call.mockImplementation((read: (client: typeof api) => Promise<unknown>) => read(api));
  try {
    await act(async () => root.render(<Drawer close={() => undefined} entryId="entry"
      threadId={undefined} runId={undefined} run={undefined} focus={undefined} />));
    expect(reads).toEqual(runs.slice(0, 6).map((run) => run.id));
    const right = host.querySelector<HTMLSelectElement>('[data-testid="compare-right-run"]')!;
    await act(async () => { right.value = "run-8"; right.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(right.value).toBe("run-8");
    expect(reads).toHaveLength(6);

    await act(async () => release());
    expect(reads.slice().sort()).toEqual(runs.map((run) => run.id));
    for (const run of runs) {
      expect(Array.from(right.options).find((option) => option.value === run.id)?.text).toContain(`Input for ${run.id}`);
    }
  } finally {
    await act(async () => { release(); root.unmount(); });
    host.remove();
  }
});
