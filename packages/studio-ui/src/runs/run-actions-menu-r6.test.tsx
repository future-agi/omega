// @vitest-environment jsdom
// Runs › Run actions belongs to the run whose ⋯ was pressed, not to a row position: Esc closes it and gives focus back to
// that ⋯, a press outside it closes it, and when the list is read again in another order it never ends up on another run
// (it closes), and a ticked checkbox stays with its run.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { RunsScreen } from "./RunsSheet.js";

const h = vi.hoisted(() => ({ epoch: 0, order: [] as string[] }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: h.epoch, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: h.epoch, gate: { kind: "ready" } })
}));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

const run = (id: string): StudioRunListItem => ({
  id, workflowId: "wf-support", traceId: `trace-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z",
  updatedAt: "2026-11-19T10:00:01.000Z", lastCheckpointId: null, threadId: `thread-${id}`, entryId: "support-agent", project: null
});
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && url.pathname === "/studio/v1/runs") {
    const runs = h.order.map(run);
    return new Response(JSON.stringify({ runs, total: runs.length, nextOffset: null }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(JSON.stringify({ error: { code: "not_found", message: "Not in this fixture" } }), { status: 404 });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let root: Root | undefined;
let host: HTMLElement | undefined;
const settle = async () => { for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); }); };
const render = async () => { await act(async () => { root!.render(<RunsScreen navigate={() => undefined} />); }); await settle(); };
const menu = () => host!.querySelector<HTMLElement>('[role="menu"][aria-label^="Run actions"]');
const dots = (id: string) => host!.querySelector<HTMLButtonElement>(`[data-testid="run-actions"][data-run-id="${id}"]`)!;
const open = async (id: string) => { await act(async () => { dots(id).click(); }); expect(menu(), "the menu opens").not.toBeNull(); };
/** The run the open menu's items act on. */
const menuRun = () => menu()?.querySelector<HTMLElement>("[data-run-id]")?.dataset["runId"];

beforeEach(async () => {
  h.epoch = 0; h.order = ["run_a", "run_b", "run_c"];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render();
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

describe("Runs › Run actions follows its run and closes like every menu", () => {
  it("closes on Esc (focus back to its ⋯), on a press outside, and never moves to another run when the list is read again in another order", async () => {
    // (a) Esc
    await open("run_b");
    expect(menuRun()).toBe("run_b");
    const item = menu()!.querySelector<HTMLElement>('[role="menuitem"]')!;
    item.focus();
    await act(async () => { item.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(menu(), "Esc closes Run actions").toBeNull();
    expect(document.activeElement).toBe(dots("run_b"));

    // (b) a press outside
    await open("run_b");
    await act(async () => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(menu(), "a press outside closes Run actions").toBeNull();

    // (c) the list is read again with run_b now first: the menu is closed or still on run_b, and run_b's tick stays with run_b.
    await open("run_b");
    const tick = host!.querySelectorAll<HTMLInputElement>('[data-testid="runs-select"]')[1]!;
    await act(async () => { tick.click(); });
    h.order = ["run_b", "run_c", "run_a"]; h.epoch += 1;
    await render();
    expect([undefined, "run_b"]).toContain(menuRun());
    const ticked = [...host!.querySelectorAll<HTMLInputElement>('[data-testid="runs-select"]')].filter((box) => box.checked)
      .map((box) => box.closest("li")!.querySelector<HTMLElement>('[data-testid="runs-row"]')!.dataset["runId"]);
    expect(ticked.every((id) => id === "run_b")).toBe(true);
  });
});
