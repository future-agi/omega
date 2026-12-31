// @vitest-environment jsdom
// Deleting the ticked runs of the runs list together: which runs it offers, what it asks first, what it sends, what it says when
// some are gone or kept, and that it names the agent's memory only when there is something in it.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StudioClient,
  StudioClientError,
  type StudioRunListItem,
} from "@omega/studio-protocol/client";
import { deleteResultWords, deleteRuns } from "./DeleteRuns.js";
import { RunsScreen } from "./RunsSheet.js";

const gone = () => new StudioClientError(404, "not_found", "run was not found");
const busy = () =>
  new StudioClientError(409, "run_not_deletable", "Delete dependent replies first.");

describe("deleteRuns", () => {
  it("goes on past a run that is gone and one the server keeps, and says each", async () => {
    const asked: string[] = [];
    const result = await deleteRuns(
      async (id) => {
        asked.push(id);
        if (id === "gone") throw gone();
        if (id === "kept") throw busy();
      },
      ["one", "gone", "kept", "two"],
    );
    expect(asked).toEqual(["one", "gone", "kept", "two"]);
    expect(result).toEqual({
      deleted: ["one", "two"],
      missing: ["gone"],
      kept: new Map([["kept", "Delete dependent replies first."]]),
    });
    expect(deleteResultWords(result)).toBe(
      "Deleted 2 runs. 1 run was already gone, or not yours to delete. Couldn't delete 1 run: Delete dependent replies first.",
    );
  });

  it("ends at an error that is about all of them, and names how many are left", async () => {
    const asked: string[] = [];
    const result = await deleteRuns(
      async (id) => {
        asked.push(id);
        if (id === "two") throw new Error("The server cannot be reached.");
      },
      ["one", "two", "three"],
    );
    expect(asked).toEqual(["one", "two"]);
    expect(result.broken?.left).toEqual(["two", "three"]);
    expect(deleteResultWords(result)).toBe(
      "Deleted 1 run. Couldn't delete the other 2 runs: The server cannot be reached.",
    );
  });
});

const mocks = vi.hoisted(() => ({ connection: undefined as unknown }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => mocks.connection,
  useOptionalConnection: () => mocks.connection,
}));

const item = (id: string, status: string, threadId: string | null = null): StudioRunListItem =>
  ({
    id,
    entryId: "helper",
    workflowId: "helper",
    threadId,
    status,
    project: null,
    createdAt: "2026-06-01T12:00:00.000Z",
    updatedAt: "2026-06-01T12:00:00.000Z",
  }) as unknown as StudioRunListItem;

let rows: StudioRunListItem[] = [];
let deleted: string[] = [];
let memories: string[] = [];
let may: string[] | undefined;
let deletesRuns = true;
let host: HTMLElement;
let root: Root | undefined;
const all = (id: string): HTMLElement[] => [
  ...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`),
];
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((done) => setTimeout(done, 0)));
};
const click = async (id: string, at = 0): Promise<void> => {
  await act(async () => all(id)[at]!.click());
  await settle();
};
const mount = async (screen: ReactElement): Promise<void> => {
  root = createRoot(host);
  await act(async () => root!.render(screen));
  await settle();
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  rows = [
    item("one", "succeeded", "chat_a"),
    item("two", "running"),
    item("three", "failed", "chat_a"),
    item("four", "cancelled", "chat_b"),
  ];
  deleted = [];
  memories = [];
  may = undefined;
  deletesRuns = true;
  host = document.createElement("div");
  document.body.append(host);
  const api = new StudioClient({ baseUrl: "http://127.0.0.1:4190", token: "t" });
  vi.spyOn(api, "listRuns").mockImplementation(
    async () => ({ runs: rows, total: rows.length, nextOffset: null }) as never,
  );
  vi.spyOn(api, "deleteRun").mockImplementation((async (id: string) => {
    if (!rows.some((row) => row.id === id)) throw gone();
    deleted.push(id);
    rows = rows.filter((row) => row.id !== id);
  }) as never);
  vi.spyOn(api, "getRunMemory").mockImplementation((async () => ({
    available: true,
    records: memories.map((content, at) => ({
      id: `m${at}`,
      scope: "agent",
      content,
      tags: [],
      createdAt: "2026-06-01T12:00:00.000Z",
    })),
  })) as never);
  vi.spyOn(api, "send").mockRejectedValue(gone());
  const info = () => ({
    store: { kind: "sqlite", location: null, deletesRuns },
    capabilities: [],
    ...(may === undefined ? {} : { caller: { permissions: may }, may }),
  });
  mocks.connection = {
    epoch: 1,
    gate: { kind: "ready" },
    connection: {
      api,
      get info() {
        return info();
      },
      call: async (work: (client: StudioClient) => Promise<unknown>) => work(api),
    },
  };
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  vi.restoreAllMocks();
});

describe("the runs list", () => {
  it("offers the ticked runs that have ended, asks first, deletes them and reads the list again", async () => {
    await mount(<RunsScreen navigate={() => undefined} />);
    expect(all("runs-delete")).toEqual([]);
    await click("runs-select-all");
    expect([all("runs-stop")[0]!.textContent, all("runs-delete")[0]!.textContent]).toEqual([
      "Stop 1 run",
      "Delete 3 runs",
    ]);
    await click("runs-delete");
    expect(deleted).toEqual([]);
    expect(host.querySelector('[aria-label="Confirm delete"]')!.textContent).toContain(
      "Delete 3 runs? Their stored data is deleted; the chats stay. This can't be undone.",
    );
    expect(document.activeElement).toBe(all("runs-delete-keep")[0]);
    await click("runs-delete-keep");
    expect([deleted, document.activeElement]).toEqual([[], all("runs-delete")[0]]);
    await click("runs-delete");
    await click("runs-delete-confirm");
    expect(deleted).toEqual(["one", "three", "four"]);
    expect(all("runs-notice")[0]!.textContent).toBe("Deleted 3 runs.");
    expect([all("runs-row").length, all("runs-delete")]).toEqual([1, []]);
  });

  it("names the agent's memory only when there is something in it", async () => {
    await mount(<RunsScreen navigate={() => undefined} />);
    await click("runs-select-all");
    await click("runs-delete");
    expect(all("memory-stays")).toEqual([]);
    await click("runs-delete-keep");
    memories = ["The learner lives in Lisbon."];
    await click("runs-delete");
    expect(all("memory-stays")[0]!.textContent).toBe(
      "What the agent saved to its memory stays. See its memories",
    );
  });

  it("names each agent when the ticked runs are of more than one", async () => {
    rows = [
      item("one", "succeeded"),
      { ...item("two", "failed"), entryId: "coach" } as StudioRunListItem,
    ];
    memories = ["The learner lives in Lisbon."];
    await mount(<RunsScreen navigate={() => undefined} />);
    await click("runs-select-all");
    await click("runs-delete");
    expect(all("memory-stays").map((line) => line.textContent)).toEqual([
      "What helper saved to its memory stays. See its memories",
      "What coach saved to its memory stays. See its memories",
    ]);
  });

  it("is not there where the store keeps its runs", async () => {
    deletesRuns = false;
    await mount(<RunsScreen navigate={() => undefined} />);
    await click("runs-select-all");
    expect(all("runs-delete")).toEqual([]);
  });
});
