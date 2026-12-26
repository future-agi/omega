// @vitest-environment jsdom
// The sentence about an agent's memory in a question that deletes a run or a chat: when it is there, and that the memories open
// over the question and close by themselves.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryStays } from "./MemoryStays.js";

const mocks = vi.hoisted(() => ({ connection: undefined as unknown }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useOptionalConnection: () => mocks.connection,
}));
vi.mock("./memory-menu.js", () => ({
  memoryDrawer: {
    Drawer: ({ runId, close }: { readonly runId: string; readonly close: () => void }) => (
      <aside data-testid="memories" data-run={runId}>
        <input data-testid="search" />
        <button type="button" data-testid="close" onClick={close} />
      </aside>
    ),
  },
}));

let host: HTMLElement;
let root: Root;
let records: Record<string, readonly string[] | "unread">;
let asked: string[];
const outer = vi.fn();
const get = (id: string): HTMLElement | null => host.querySelector(`[data-testid="${id}"]`);
const show = async (runIds: readonly string[]): Promise<void> => {
  await act(async () =>
    root.render(
      <div onKeyDown={outer} onClick={outer}>
        <MemoryStays runIds={runIds} />
      </div>,
    ),
  );
  await act(async () => new Promise((done) => setTimeout(done, 0)));
};
const press = async (target: Element, key: string): Promise<void> => {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await act(async () => new Promise((done) => setTimeout(done, 0)));
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  asked = [];
  outer.mockReset();
  const getRunMemory = async (runId: string) => {
    asked.push(runId);
    const of = records[runId] ?? [];
    if (of === "unread") throw new Error("no answer");
    return { available: true, records: of };
  };
  mocks.connection = {
    connection: {
      call: (work: (api: { getRunMemory: typeof getRunMemory }) => Promise<unknown>) =>
        work({ getRunMemory }),
    },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it("says nothing without a memory, and asks at most ten runs until one has something", async () => {
  records = {};
  await show(Array.from({ length: 30 }, (_, at) => `run_${at}`));
  expect([asked.length, get("memory-stays")]).toEqual([10, null]);
  asked = [];
  records = { b: "unread", c: ["a fact"] };
  await show(["a", "b", "c", "d"]);
  expect(asked).toEqual(["a", "b", "c"]);
  expect(get("memory-stays")!.textContent).toBe(
    "What the agent saved to its memory stays. See its memories",
  );
});

it("opens the memories over the question; Esc closes only them and gives the focus back", async () => {
  records = { a: ["a fact"] };
  await show(["a"]);
  await act(async () => get("memory-stays-open")!.click());
  expect(get("memories")!.dataset["run"]).toBe("a");
  expect(document.activeElement!.contains(get("memories"))).toBe(true);
  outer.mockReset();
  await act(async () => get("search")!.click());
  await press(get("search")!, "x");
  expect(get("memories")).not.toBeNull();
  await press(get("search")!, "Escape");
  expect([get("memories"), outer.mock.calls.length]).toEqual([null, 0]);
  expect(document.activeElement).toBe(get("memory-stays-open"));
});

it("goes away when the person has deleted what was in it", async () => {
  records = { a: ["a fact"] };
  await show(["a"]);
  await act(async () => get("memory-stays-open")!.click());
  records = {};
  await act(async () => get("close")!.click());
  await act(async () => new Promise((done) => setTimeout(done, 0)));
  expect(get("memory-stays")).toBeNull();
});
