// @vitest-environment jsdom
// Runs › Run actions, left by a press or by Tab: the first press outside an open row menu only closes it (the run under the press
// is not opened by that same press; the next press opens it), a press that does not end in a click leaves the next click alone,
// and Tab out of the open menu closes it. Deterministic component interactions with a mocked server answer; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { RunsScreen } from "./RunsSheet.js";

vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

const run = (id: string): StudioRunListItem => ({
  id, workflowId: "wf-support", traceId: `trace-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z",
  updatedAt: "2026-11-19T10:00:01.000Z", lastCheckpointId: null, threadId: `thread-${id}`, entryId: "support-agent", project: null
});
const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
  const url = new URL(input), method = (init?.method ?? "GET").toUpperCase();
  if (method === "GET" && url.pathname === "/studio/v1/runs") {
    const runs = ["run_a", "run_b", "run_c"].map(run);
    return new Response(JSON.stringify({ runs, total: runs.length, nextOffset: null }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(JSON.stringify({ error: { code: "not_found", message: "Not in this fixture" } }), { status: 404 });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let root: Root | undefined;
let host: HTMLElement | undefined;
const settle = async () => { for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); }); };
const menu = () => host!.querySelector<HTMLElement>('[role="menu"][aria-label^="Run actions"]');
const dots = (id: string) => host!.querySelector<HTMLButtonElement>(`[data-testid="run-actions"][data-run-id="${id}"]`)!;
const row = (id: string) => host!.querySelector<HTMLButtonElement>(`[data-testid="runs-row"][data-run-id="${id}"]`)!;
const open = async (id: string) => { await act(async () => { dots(id).click(); }); expect(menu(), "the menu opens").not.toBeNull(); };
/** A press on `target` as a pointer makes it: pointerdown, then (unless it became a scroll) the click. */
const press = async (target: HTMLElement, clicks = true) => {
  await act(async () => { target.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
  if (clicks) await act(async () => { target.click(); });
};

beforeEach(async () => {
  location.hash = "#/runs";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<RunsScreen navigate={() => undefined} />); });
  await settle();
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

describe("Runs › Run actions, left by a press outside or by Tab", () => {
  it("the first press on another run's row only closes the open menu; the next press opens that run", async () => {
    await open("run_b");
    await press(row("run_a"));
    expect(menu(), "the press closes the menu").toBeNull();
    expect(location.hash, "the press does not open run_a").toBe("#/runs");
    await press(row("run_a"));
    expect(location.hash, "the next press opens run_a").not.toBe("#/runs");
  });

  it("a press outside that ends in no click (a scroll) leaves the next click to do its work", async () => {
    await open("run_b");
    await press(row("run_c"), false);
    expect(menu()).toBeNull();
    await press(row("run_a"));
    expect(location.hash, "the next press opens run_a").not.toBe("#/runs");
  });

  it("Tab out of the open menu closes it", async () => {
    await open("run_b");
    expect(document.activeElement?.getAttribute("role")).toBe("menuitem");
    await act(async () => { dots("run_c").focus(); });
    expect(menu(), "focus leaving the menu closes it").toBeNull();
  });

  it("focus moving between the menu and its own ⋯ keeps it open", async () => {
    await open("run_b");
    await act(async () => { dots("run_b").focus(); });
    expect(menu()).not.toBeNull();
  });
});

describe("Runs › Run actions on a phone", () => {
  it("opens under its ⋯ (right-aligned to it), so it does not cover its own run's title, which takes the row's width there", async () => {
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const sheet = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "runs.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const phone = sheet.slice(sheet.indexOf("@media (max-width: 599px)"));
    const menuRule = [...phone.slice(0, phone.indexOf("}\n}") + 3).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((match) => /\.runs-actions-menu\b/.test(match[1]!)).map((match) => match[2]!).join(";");
    expect(menuRule).toMatch(/top:\s*calc\(100%\s*\+/);
    expect(menuRule).toMatch(/right:\s*0/);
  });
});
