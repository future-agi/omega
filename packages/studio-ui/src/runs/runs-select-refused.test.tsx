// @vitest-environment jsdom
// The Runs list's checkboxes pick runs to add to a review queue. For a caller whose list refuses adding runs to queues they are off,
// and the reason is said once in words on its own line above the list, not only in each checkbox's hover title, which no phone shows.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { RunsScreen } from "./RunsSheet.js";

const run = (id: string): StudioRunListItem => ({
  id, workflowId: "wf-support", traceId: `trace-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z",
  updatedAt: "2026-11-19T10:00:01.000Z", lastCheckpointId: null, threadId: `thread-${id}`, entryId: "support-agent", project: null
});
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  if (url.pathname === "/studio/v1/runs") return new Response(JSON.stringify({ runs: [run("run_a"), run("run_b")], total: 2, nextOffset: null }), { status: 200, headers: { "content-type": "application/json" } });
  return new Response(JSON.stringify({ error: { code: "not_found", message: "Not in this fixture" } }), { status: 404 });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const info = { store: { deletesRuns: true }, caller: { may: [] as string[] } };
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return info; } };
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

let root: Root | undefined;
let host: HTMLElement | undefined;
const mount = async (element: ReactElement) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(element); });
  for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
};
beforeEach(() => { info.caller.may = []; });
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

describe("the Runs checkboxes for a caller who may not add runs to queues", () => {
  it("are off and the reason is said once, in words, on its own line", async () => {
    await mount(<RunsScreen navigate={() => undefined} />);
    const boxes = [...host!.querySelectorAll<HTMLInputElement>('[data-testid="runs-select"]')];
    expect(boxes).toHaveLength(2);
    expect(boxes.every((box) => box.disabled)).toBe(true);
    const notes = host!.querySelectorAll('[data-testid="runs-select-refused"]');
    expect(notes, "one line says why, not a hover title per row").toHaveLength(1);
    expect(notes[0]!.classList.contains("refused-note")).toBe(true);
    expect(notes[0]!.textContent).toBe(CALLER_REFUSED_REASON["queues:add"]);
  });

  it("say nothing more for a caller who may add runs to queues", async () => {
    info.caller.may = ["queues:add"];
    await mount(<RunsScreen navigate={() => undefined} />);
    expect([...host!.querySelectorAll<HTMLInputElement>('[data-testid="runs-select"]')].some((box) => box.disabled)).toBe(false);
    expect(host!.querySelector('[data-testid="runs-select-refused"]')).toBeNull();
  });
});
