// Saves while a run goes on, against a REAL worker process: what waits for the new code is refused only when that code takes too long
// to load, not because the run does; and the saves that came meanwhile are loaded by the same worker, not by one more.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { StudioWorkerHost, type StudioWorkerHostOptions } from "./host.js";

const WORKER = fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Between two private parts of the host: its book of the runs that are going, and what waits for the worker. */
interface Inside {
  readonly attempts: { whenIdle(): Promise<void>; readonly size: number };
  whenReady(): Promise<void>;
}

async function start(options: Partial<StudioWorkerHostOptions> = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-host-saves-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [] }));
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root },
    root,
    workerEntry: WORKER,
    typescript: { loader: "none", execArgv: [] },
    env: { PATH: path.dirname(process.execPath), HOME: root, TMPDIR: root, LANG: "C", LC_ALL: "C" },
    ...options,
  });
  cleanups.push(() => host.close());
  const inside = host as unknown as Inside;
  // One run goes on until the test ends it.
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  vi.spyOn(inside.attempts, "size", "get").mockReturnValue(1);
  vi.spyOn(inside.attempts, "whenIdle").mockReturnValue(ended);
  const waits = () => {
    let state = "waits";
    void inside.whenReady().then(
      () => {
        state = "goes on";
      },
      (error: Error) => {
        state = error.message;
      },
    );
    return () => state;
  };
  return { host, end, waits };
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it.each([
  ["with --reload defer", { reload: "defer" }],
  ["after the runs were let finish", {}],
] as const)(
  "counts the time of the new worker, not that of the run (%s)",
  async (_, options) => {
    const { host, end, waits } = await start({ ...options, readyWaitMs: 1_000 });
    const reloaded = host.reload(["a.ts"]);
    host.letRunsFinish();
    const request = waits();
    // Longer than a request waits for a worker.
    await sleep(3_000);
    expect([request(), host.info().generation, host.changing()]).toEqual(["waits", 1, true]);
    end();
    await reloaded;
    // A start can take longer than the second that this host gives it, on a busy machine: what comes after it goes on in any case.
    const after = waits();
    await vi.waitFor(() => expect(after()).toBe("goes on"));
    expect([host.info().generation, host.changing()]).toEqual([2, false]);
  },
  40_000,
);

it("loads the saves that came while the run went on with one new worker", async () => {
  const { host, end, waits } = await start({ reload: "defer" });
  const events: string[] = [];
  host.subscribe(({ event }) => events.push(event.kind));
  const reloaded = host.reload(["a.ts"]);
  void host.reload(["b.ts"]);
  void host.reload(["c.ts"]);
  const request = waits();
  end();
  await reloaded;
  await vi.waitFor(() => expect(request()).toBe("goes on"));
  await sleep(500);
  expect(events).toEqual(["studio.worker.reloading", "studio.worker.reloaded"]);
  expect([host.info().generation, host.info().state]).toEqual([2, "ready"]);
}, 40_000);

it("lets go of what waits when omega dev is stopped", async () => {
  const { host, end, waits } = await start({ reload: "defer" });
  void host.reload(["a.ts"]);
  const request = waits();
  const closed = host.close();
  await vi.waitFor(() => expect(request()).toBe("Studio is closing"));
  end();
  await closed;
}, 40_000);
