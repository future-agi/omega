// @vitest-environment jsdom
// The page Runs while it stays open: new runs come in and each run says how it stands, without a reload.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  STUDIO_CHANGE_DELTA,
  STUDIO_CHANGE_SNAPSHOT,
  type StudioChangeRun,
  type StudioRunListItem,
} from "@omega/studio-protocol/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import type { StudioConnection } from "../connection/connection.js";
import { ProjectProvider } from "../changes/ProjectProvider.js";
import { RunsScreen } from "./RunsSheet.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const at = (minute: number, second = 0) =>
  new Date(Date.UTC(2026, 11, 26, 9, minute, second)).toISOString();
const run = (n: number, status: StudioRunListItem["status"] = "succeeded"): StudioRunListItem => ({
  id: `run_${String(n).padStart(8, "0")}`,
  workflowId: "desk",
  traceId: `t${n}`,
  status,
  createdAt: at(n),
  updatedAt: at(n, 1),
  lastCheckpointId: null,
  threadId: null,
  entryId: "desk",
  project: null,
});
const change = ({ id, status, updatedAt }: StudioRunListItem): StudioChangeRun => ({
  id,
  threadId: null,
  entryId: "desk",
  status,
  toolCallWaiting: false,
  attempt: 1,
  lastCheckpointId: null,
  updatedAt,
});

/** What the server holds, newest first, and the stream it tells the page's store through. */
let stored: StudioRunListItem[] = [];
let push: (frame: { event: string; data: string }) => void = () => undefined;
let reads: string[] = [];
let answer: () => Promise<void> = async () => undefined;
const listRuns = async (query: { limit?: number; offset?: number; status?: string }) => {
  reads.push(`${query.status ?? "all"} ${query.offset ?? 0}+${query.limit ?? 50}`);
  await answer();
  const all = stored.filter(
    (one) => query.status === undefined || query.status.split(",").includes(one.status),
  );
  const offset = query.offset ?? 0;
  const runs = all.slice(offset, offset + (query.limit ?? 50));
  const next = offset + runs.length;
  return { runs, total: all.length, nextOffset: next < all.length ? next : null };
};
const api = {
  listRuns,
  openStream: (
    _path: string,
    handlers: { onFrame: (frame: { event: string; data: string }) => void; signal: AbortSignal },
  ) => {
    push = handlers.onFrame;
    const none = { interrupts: [], threads: [] };
    push({
      event: STUDIO_CHANGE_SNAPSHOT,
      data: JSON.stringify({
        kind: STUDIO_CHANGE_SNAPSHOT,
        epoch: "e",
        seq: 0,
        runs: stored.map(change),
        ...none,
      }),
    });
    return {
      done: new Promise<void>((end) => handlers.signal.addEventListener("abort", () => end())),
      close: () => undefined,
    };
  },
  send: async () => ({}),
};
const connection = {
  info: { capabilities: [], store: { deletesRuns: true } },
  gate: { kind: "ready" },
  current: { kind: "ready" },
  epoch: 1,
  api,
  streamGroup: () => undefined,
  report: () => undefined,
  subscribe: () => () => undefined,
  subscribeOffer: () => () => undefined,
  networkBack: () => undefined,
  networkGone: () => undefined,
  probe: async () => undefined,
  call: <T,>(ask: (client: typeof api) => Promise<T>) => ask(api),
} as unknown as StudioConnection;

/** The server's store changed: the stream says which runs, as it does. */
let seq = 0;
async function tell(...changed: StudioRunListItem[]) {
  for (const one of changed)
    stored = [one, ...stored.filter((held) => held.id !== one.id)].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
  const none = {
    removedRunIds: [],
    threads: [],
    removedThreadIds: [],
    interrupts: [],
    removedInterruptIds: [],
  };
  await act(async () =>
    push({
      event: STUDIO_CHANGE_DELTA,
      data: JSON.stringify({
        kind: STUDIO_CHANGE_DELTA,
        epoch: "e",
        seq: ++seq,
        runs: changed.map(change),
        ...none,
      }),
    }),
  );
}
const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

let root: Root;
let host: HTMLElement;
let top = 0;
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(at(30)) });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  reads = [];
  top = 0;
  seq = 0;
  answer = async () => undefined;
  stored = [run(3, "running"), run(2, "waiting"), run(1)];
  vi.spyOn(HTMLUListElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ top }) as DOMRect,
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
async function open(status = "") {
  await act(async () =>
    root.render(
      <ConnectionProvider connection={connection}>
        <ProjectProvider>
          <RunsScreen navigate={() => undefined} status={status} />
        </ProjectProvider>
      </ConnectionProvider>,
    ),
  );
  await pass(10);
}
const listed = () =>
  [...host.querySelectorAll<HTMLElement>('[data-testid="runs-row"]')].map(
    (row) =>
      `${Number(row.dataset.runId!.slice(4))} ${row.querySelector<HTMLElement>("[data-status]")!.dataset.status}`,
  );
const text = (id: string) => host.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
const press = (id: string) =>
  act(async () => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click());

it("says how each run stands as soon as it changes, and reads nothing for it", async () => {
  await open();
  expect(listed()).toEqual(["3 running", "2 waiting", "1 succeeded"]);
  await tell({ ...run(3), updatedAt: at(20) }, { ...run(2, "cancelled"), updatedAt: at(20) });
  expect(listed()).toEqual(["3 succeeded", "2 cancelled", "1 succeeded"]);
  await pass(60_000);
  expect(reads).toEqual(["all 0+50"]);
});

it("brings new runs to the top, with one read for several of them", async () => {
  await open();
  await tell(run(4, "running"));
  await tell(run(5, "running"));
  await pass(10);
  expect(listed().slice(0, 3)).toEqual(["5 running", "4 running", "3 running"]);
  expect(text("runs-count")).toBe("Showing 5 of 5");
  expect(reads).toHaveLength(2);
  // Many runs one after the other: at most one look every two seconds.
  for (let n = 6; n < 16; n += 1) {
    await tell(run(n));
    await pass(200);
  }
  await pass(3_000);
  expect(listed()[0]).toBe("15 succeeded");
  expect(reads.length).toBeLessThanOrEqual(5);
});

it("a run that began while the page was opening is not missed", async () => {
  const late = run(4, "running");
  answer = async () => {
    answer = async () => undefined;
    stored = [late, ...stored];
  };
  // The list was read before it, the stream's first word came after it.
  const before = [...stored];
  listRunsOnce(before);
  await open();
  await pass(2_500);
  expect(listed()[0]).toBe("4 running");
});

it("a person who has scrolled down is told, and nothing moves until they ask", async () => {
  await open();
  top = -400;
  await tell(run(4), run(5));
  await pass(10);
  expect(listed()).toHaveLength(3);
  expect(text("runs-news")).toBe("2 new runs: show them");
  await tell(run(6));
  await pass(2_500);
  expect(text("runs-news")).toBe("3 new runs: show them");
  await tell({ ...run(3), updatedAt: at(20) });
  expect(listed()[0], "how a run stands is still said at once").toBe("3 succeeded");
  await press("runs-news");
  expect(listed()).toHaveLength(6);
  expect(host.querySelector('[data-testid="runs-news"]')).toBeNull();
});

it("no row moves under an open menu; it is made up for when the menu closes", async () => {
  await open();
  await press("run-actions");
  await tell(run(4));
  await pass(10);
  expect(listed()).toHaveLength(3);
  expect(text("runs-news")).toBe("1 new run: show it");
  await press("run-actions");
  await pass(10);
  expect(listed()).toHaveLength(4);
  expect(host.querySelector('[data-testid="runs-news"]')).toBeNull();
});

it("a list of one status takes in a run that comes to it and lets one go that left it", async () => {
  await open("running");
  expect(listed()).toEqual(["3 running"]);
  await tell({ ...run(2, "running"), updatedAt: at(20) });
  await pass(10);
  expect(listed()).toEqual(["3 running", "2 running"]);
  await tell({ ...run(3), updatedAt: at(21) });
  await pass(2_500);
  expect(listed()).toEqual(["2 running"]);
});

it("a look that fails leaves the list as it is and is made again later", async () => {
  await open();
  answer = async () => {
    throw new Error("no answer");
  };
  await tell(run(4));
  await pass(5_000);
  expect(listed()).toHaveLength(3);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(reads).toHaveLength(2);
  answer = async () => undefined;
  await pass(30_000);
  expect(listed()[0]).toBe("4 succeeded");
});

it("Load more goes on while a run comes in, and the new one is not lost", async () => {
  stored = Array.from({ length: 60 }, (_, n) => run(60 - n));
  await open();
  expect(listed()).toHaveLength(50);
  top = -400;
  await tell(run(61));
  await press("runs-more");
  await pass(2_500);
  expect(listed()).toHaveLength(60);
  expect(text("runs-news")).toBe("1 new run: show it");
  top = 0;
  await press("runs-news");
  expect(listed()[0]).toBe("61 succeeded");
});

it("the times go on", async () => {
  stored = [{ ...run(30), createdAt: at(30), updatedAt: at(30, 1) }];
  await open();
  const time = () => host.querySelector("time")!.textContent;
  expect(time()).toBe("a few seconds ago");
  await pass(121_000);
  expect(time()).toBe("2 min ago");
});

/** The first read of the list answers with these, whatever the store holds by then. */
function listRunsOnce(runs: readonly StudioRunListItem[]) {
  const real = api.listRuns;
  api.listRuns = async (query) => {
    api.listRuns = real;
    await real(query);
    return { runs: [...runs], total: runs.length, nextOffset: null };
  };
}
