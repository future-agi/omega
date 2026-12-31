// @vitest-environment jsdom
// Stopping the ticked runs of the runs list together: which runs it offers to stop, what it asks first, what it sends, and what it
// says when some had ended or could not be stopped. The server ends a batch at the first run it cannot stop.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StudioClient,
  StudioClientError,
  type StudioRunListItem,
} from "@omega/studio-protocol/client";
import { RunsScreen } from "./RunsSheet.js";
import { stopResultWords, stopRuns } from "./StopRuns.js";

/** A server's runs by id; `stuck` answers 409 and `slow` 503, as the server does, and it stops no run after them. */
class Server {
  readonly calls: string[][] = [];
  /** What happens as the call with this number (from 1) arrives, before it stops anything. */
  before: (call: number) => void | Promise<void> = () => undefined;
  constructor(readonly status: Map<string, string>) {}
  readonly cancelRuns = async ({ runIds }: { readonly runIds: readonly string[] }) => {
    const ids = [...runIds];
    this.calls.push(ids);
    await this.before(this.calls.length);
    if (ids.length > 100) throw new StudioClientError(400, "invalid_request", "provide 1 to 100");
    const gone = ids.find((id) => !this.status.has(id));
    if (gone !== undefined)
      throw new StudioClientError(404, "not_found", `Run ${gone} was not found.`);
    const skipped: { runId: string; why: string }[] = [];
    for (const id of ids) {
      const now = this.status.get(id)!;
      if (now === "stuck")
        throw new StudioClientError(409, "run_not_cancellable", "It waits for an approval.");
      if (now === "slow")
        throw new StudioClientError(503, "run_failed", "It did not stop in time.");
      if (now === "refused-caller")
        throw new StudioClientError(403, "forbidden", "Viewers may not stop runs.");
      if (["succeeded", "failed", "cancelled"].includes(now)) skipped.push({ runId: id, why: now });
      else this.status.set(id, "cancelled");
    }
    return { control: { result: { skipped } } };
  };
}
const ids = (count: number) => Array.from({ length: count }, (_, at) => `run_${at}`);

describe("stopRuns", () => {
  it("asks for up to 100 runs at once and counts the ones that had ended", async () => {
    const server = new Server(
      new Map(ids(230).map((id, at) => [id, at === 7 ? "succeeded" : "running"])),
    );
    expect(await stopRuns(server, ids(230))).toEqual({
      stopped: 229,
      finished: 1,
      elsewhere: 0,
      failed: new Map(),
    });
    expect(server.calls.map((call) => call.length)).toEqual([100, 100, 30]);
  });

  it("one run that cannot be stopped does not keep the others going", async () => {
    const all = ["a", "stuck", "b", "slow", "gone", "c", "done"];
    const server = new Server(
      new Map([
        ["a", "running"],
        ["stuck", "stuck"],
        ["b", "queued"],
        ["slow", "slow"],
        ["c", "waiting"],
        ["done", "failed"],
      ]),
    );
    const result = await stopRuns(server, all);
    expect({
      ...result,
      failed: [...result.failed].map(([id, error]) => [id, error.status]),
    }).toEqual({
      stopped: 3,
      finished: 1,
      elsewhere: 0,
      failed: [
        ["stuck", 409],
        ["slow", 503],
        ["gone", 404],
      ],
    });
    expect(["a", "b", "c"].map((id) => server.status.get(id))).toEqual([
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
    expect(stopResultWords(result)).toBe(
      "Stopped 3 runs. 1 run had already ended. Couldn't stop 2 runs: It waits for an approval. It did not stop in time. Couldn't stop 1 run: it is gone, or you may not stop it.",
    );
  });

  it("does not go on where no run can be stopped by this caller", async () => {
    const server = new Server(new Map(ids(3).map((id) => [id, "refused-caller"])));
    const result = await stopRuns(server, ids(3));
    expect([result.stopped, result.broken?.left]).toEqual([0, ids(3)]);
    expect(stopResultWords(result)).toMatch(
      /^Couldn't stop the runs: .*Viewers may not stop runs\./,
    );
    expect(server.calls).toHaveLength(1);
  });

  it("does not count as its own what somebody else stopped", async () => {
    const server = new Server(new Map(ids(5).map((id) => [id, "running"])));
    server.before = () => {
      server.status.set("run_1", "cancelled").set("run_2", "cancelled").set("run_4", "succeeded");
    };
    const result = await stopRuns(server, ids(5));
    expect(result).toEqual({ stopped: 2, finished: 1, elsewhere: 2, failed: new Map() });
    expect(stopResultWords(result)).toBe(
      "Stopped 2 runs. 3 runs had already ended or been stopped.",
    );
  });

  it("does not count them either when one of the ticked runs is gone: that call stopped none", async () => {
    const server = new Server(new Map(ids(3).map((id) => [id, "running"])));
    server.before = (call) => {
      if (call === 1) server.status.delete("run_0");
      if (call === 1) server.status.set("run_1", "cancelled");
    };
    expect(stopResultWords(await stopRuns(server, ids(3)))).toBe(
      "Stopped 1 run. 1 run had already ended or been stopped. Couldn't stop 1 run: it is gone, or you may not stop it.",
    );
  });

  it("says what was done before the connection broke, between two calls and among single ones", async () => {
    const server = new Server(new Map(ids(130).map((id) => [id, "running"])));
    server.before = (call) => {
      if (call === 2) throw new TypeError("Failed to fetch");
    };
    const result = await stopRuns(server, ids(130));
    expect([result.stopped, result.broken?.left]).toEqual([100, ids(130).slice(100)]);
    expect(stopResultWords(result)).toBe(
      "Stopped 100 runs. Couldn't stop the other 30 runs: Failed to fetch",
    );

    const single = new Server(
      new Map([
        ["a", "running"],
        ["stuck", "stuck"],
        ["b", "running"],
        ["c", "running"],
      ]),
    );
    single.before = (call) => {
      if (call === 5) throw new TypeError("Failed to fetch");
    };
    const cut = await stopRuns(single, ["a", "stuck", "b", "c"]);
    expect([cut.stopped, [...cut.failed.keys()], cut.broken?.left]).toEqual([2, ["stuck"], ["c"]]);
    expect(stopResultWords(cut)).toBe(
      "Stopped 2 runs. Couldn't stop 1 run: It waits for an approval. Couldn't stop the other 1 run: Failed to fetch",
    );
  });

  it("says once, without an id, that runs are gone or another person's", async () => {
    const server = new Server(new Map([["mine", "running"]]));
    expect(stopResultWords(await stopRuns(server, ["mine", "x", "y"]))).toBe(
      "Stopped 1 run. Couldn't stop 2 runs: they are gone, or you may not stop them.",
    );
  });

  it("says when there was nothing left to stop", () => {
    expect(stopResultWords({ stopped: 0, finished: 2, elsewhere: 0, failed: new Map() })).toBe(
      "2 runs had already ended.",
    );
    expect(stopResultWords({ stopped: 0, finished: 0, elsewhere: 0, failed: new Map() })).toBe(
      "Nothing to stop.",
    );
  });
});

let server: Server;
let limits: (string | null)[] = [];
let may: string[] | undefined;
const item = (id: string, status: string): StudioRunListItem => ({
  id,
  workflowId: "wf",
  traceId: `trace-${id}`,
  status: status as StudioRunListItem["status"],
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:00:01.000Z",
  lastCheckpointId: null,
  threadId: null,
  entryId: "support-agent",
  project: null,
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const api = new StudioClient({
  baseUrl: "http://studio.test",
  token: "fixture-only",
  fetch: async (input: string) => {
    const url = new URL(input);
    if (url.pathname !== "/studio/v1/runs")
      return json(404, { error: { code: "not_found", message: "Not in this fixture" } });
    limits.push(url.searchParams.get("limit"));
    return json(200, {
      runs: [...server.status].map(([id, status]) => item(id, status)),
      total: server.status.size,
      nextOffset: null,
    });
  },
});
vi.spyOn(api, "cancelRuns").mockImplementation((selection) =>
  "runIds" in selection
    ? (server.cancelRuns(selection) as never)
    : Promise.reject(new Error("only by id")),
);
const connection = {
  call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api),
  get info() {
    return { store: { deletesRuns: true }, ...(may === undefined ? {} : { caller: { may } }) };
  },
};
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
}));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let root: Root | undefined;
let host = document.createElement("div");
const settle = async () => {
  for (let i = 0; i < 8; i += 1)
    await act(async () => {
      await new Promise((done) => setTimeout(done, 0));
    });
};
const mount = async (element: ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(element);
  });
  await settle();
};
const all = (id: string) => [...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const click = async (id: string, at = 0) => {
  await act(async () => {
    all(id)[at]!.click();
  });
  await settle();
};
const ticked = () => all("runs-select").filter((box) => (box as HTMLInputElement).checked).length;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Element.prototype.scrollIntoView = () => undefined;
  limits = [];
  may = undefined;
  server = new Server(
    new Map([
      ["one", "running"],
      ["two", "waiting"],
      ["three", "succeeded"],
      ["four", "queued"],
    ]),
  );
});
afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  host.remove();
});

describe("the runs list", () => {
  it("picks all listed runs, asks first, stops the ones that still go, and reads the list again", async () => {
    await mount(<RunsScreen navigate={() => undefined} />);
    expect(all("runs-stop")).toEqual([]);
    await click("runs-select-all");
    expect([ticked(), all("runs-select-all")[0]!.textContent]).toEqual([4, "Select none"]);
    expect(all("runs-stop")[0]!.textContent).toBe("Stop 3 runs");
    await click("runs-stop");
    expect(server.calls).toEqual([]);
    expect(host.querySelector('[aria-label="Confirm stop"]')!.textContent).toContain(
      "Stop 3 runs? What they did so far stays, but a stopped run can't go on. 1 of them waits for an answer, which nobody can give any more then.",
    );
    expect(document.activeElement).toBe(all("runs-stop-keep")[0]);
    await click("runs-stop-keep");
    expect([server.calls, document.activeElement]).toEqual([[], all("runs-stop")[0]]);
    await click("runs-stop");
    await click("runs-stop-confirm");
    expect(server.calls).toEqual([["one", "two", "four"]]);
    expect(all("runs-notice")[0]!.textContent).toBe("Stopped 3 runs.");
    expect(document.activeElement).toBe(all("runs-notice")[0]);
    expect([ticked(), all("runs-stop"), limits]).toEqual([0, [], ["50", "50"]]);
    expect(host.querySelectorAll('[data-status="cancelled"]')).toHaveLength(3);
  });

  it("keeps the runs ticked that could not be stopped, with the reason", async () => {
    server.status.set("two", "stuck");
    // The list calls it waiting; the server refuses to stop it.
    const listed = item("two", "waiting");
    const list = vi.spyOn(api, "listRuns").mockImplementation(async () => ({
      runs: [...server.status].map(([id, status]) => (id === "two" ? listed : item(id, status))),
      total: 4,
      nextOffset: null,
    }));
    await mount(<RunsScreen navigate={() => undefined} />);
    await click("runs-select-all");
    await click("runs-stop");
    await click("runs-stop-confirm");
    expect(all("runs-notice")[0]!.textContent).toBe(
      "Stopped 2 runs. Couldn't stop 1 run: It waits for an approval.",
    );
    expect([ticked(), all("runs-stop")[0]!.textContent]).toEqual([1, "Stop 1 run"]);
    list.mockRestore();
  });

  it("says what came of it and reads the list again when the filter changes while it stops", async () => {
    let release = (): void => undefined;
    server.before = () =>
      new Promise<void>((done) => {
        release = done;
      });
    const navigate = vi.fn();
    await mount(<RunsScreen navigate={navigate} />);
    await click("runs-select-all");
    await click("runs-stop");
    await click("runs-stop-confirm");
    expect(document.activeElement?.textContent).toBe("Stopping…");
    await act(async () => {
      root!.render(<RunsScreen navigate={navigate} status="running" />);
    });
    await settle();
    expect([all("runs-stop"), all("runs-notice"), ticked()]).toEqual([[], [], 0]);
    const before = limits.length;
    await act(async () => {
      release();
    });
    await settle();
    expect(all("runs-notice")[0]!.textContent).toBe("Stopped 3 runs.");
    expect([limits.length, ticked()]).toEqual([before + 1, 0]);
    expect(host.querySelectorAll('[data-status="cancelled"]')).toHaveLength(3);
  });

  it("takes the tick from a run that is gone", async () => {
    await mount(<RunsScreen navigate={() => undefined} />);
    await click("runs-select-all");
    server.status.delete("one");
    await click("runs-stop");
    await click("runs-stop-confirm");
    expect(all("runs-notice")[0]!.textContent).toBe(
      "Stopped 2 runs. Couldn't stop 1 run: it is gone, or you may not stop it.",
    );
    expect([ticked(), all("runs-add-selected")]).toEqual([0, []]);
  });

  it("offers it to a caller who may run agents but not fill review queues", async () => {
    may = ["run"];
    await mount(<RunsScreen navigate={() => undefined} />);
    await click("runs-select");
    expect(all("runs-stop")).toHaveLength(1);
    expect(all("runs-add-selected")).toEqual([]);
    expect(all("runs-select-refused")).toEqual([]);
  });
});
