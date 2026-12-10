// The Runs sheet marks each run as a fork (or replay, or copy) of another run, or as an original, in words and with an
// icon, never by colour alone. The list summary carries no lineage, so the mark comes from each run's record, read as
// the row's title is.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { RunsSheet } from "./RunsSheet.js";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

const item = (id: string): StudioRunListItem => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z",
  updatedAt: "2026-11-19T10:00:01.000Z", lastCheckpointId: null, threadId: "thread-1", entryId: "nested", project: null
});
const views: Record<string, unknown> = {
  "run_original_aaaa1111": { id: "run_original_aaaa1111", steps: [{ nodeId: "input", input: { topic: "sample-1" } }], checkpoints: [] },
  "run_fork_bbbb2222": { id: "run_fork_bbbb2222", steps: [{ nodeId: "input", input: { topic: "sample-1" } }], checkpoints: [],
    lineage: { relation: "fork", parentRunId: "run_original_aaaa1111", parentCheckpointId: "cp", parentStep: 2, rootRunId: "run_original_aaaa1111",
      editedNodeIds: ["research"], inheritedNodeIds: [], reason: null, createdAt: "2026-11-19T10:00:00.000Z" } }
};
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.pathname === "/studio/v1/runs") return json({ runs: [item("run_fork_bbbb2222"), item("run_original_aaaa1111")], total: 2, nextOffset: null });
  const one = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
  if (one !== null && Object.hasOwn(views, decodeURIComponent(one[1]!))) return json(views[decodeURIComponent(one[1]!)]);
  return json({ error: { code: "not_found", message: "Not in this fixture" } }, 404);
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });

describe("Runs sheet: fork or original", () => {
  it("marks a fork with its parent and an original as original, each in words with an icon", async () => {
    host = new ActionHost(() => <RunsSheet close={() => undefined} />);
    await host.settle(); await host.settle();
    const marks = controls(host.tree, "runs-row-origin");
    expect(marks).toHaveLength(2);
    const html = (at: number) => renderToStaticMarkup(<>{marks[at]}</>);
    const text = (at: number) => html(at).replace(/<[^>]*>/g, "");
    expect(text(0)).toContain("Fork of sample-1");
    expect(html(0)).toMatch(/<span[^>]*class="runs-origin-icon"[^>]*aria-hidden="true"[^>]*>⑂<\/span>/);
    expect(text(1)).toContain("Original");
    expect(html(1)).toMatch(/class="runs-origin-icon"/);
    expect(text(1)).not.toContain("Fork");
  });
});
