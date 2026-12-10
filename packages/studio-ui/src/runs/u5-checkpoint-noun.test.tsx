// One noun for one concept: a Runs row's ⋯ menu names Compare by the docs' noun, "Compare checkpoints", not "saved points".
// Deterministic component render through the protocol client's HTTP serialization; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { RunsSheet } from "./RunsSheet.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));

const run: StudioRunListItem = {
  id: "run_threaded_bbbb2222", workflowId: "wf-support-agent", traceId: "trace-1", status: "succeeded", createdAt: "2026-11-19T10:00:00.000Z",
  updatedAt: "2026-11-19T10:00:01.000Z", lastCheckpointId: null, threadId: "thread-1", entryId: "support-agent", project: null
};
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  if (url.pathname === "/studio/v1/runs") return new Response(JSON.stringify({ runs: [run], total: 1, nextOffset: null }), { status: 200, headers: { "content-type": "application/json" } });
  return new Response(JSON.stringify({ error: { code: "not_found", message: "Not in this fixture" } }), { status: 404 });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
beforeEach(() => {
  const listens = { addEventListener: () => undefined, removeEventListener: () => undefined };
  vi.stubGlobal("document", listens); vi.stubGlobal("window", listens);
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("a Runs row's Compare item", () => {
  it("reads Compare checkpoints", async () => {
    host = new ActionHost(() => <RunsSheet close={() => undefined} />);
    await host.settle();
    click(host, "run-actions", 0);
    const item = controls(host.tree, "runs-compare");
    expect(item, "the row's menu offers Compare").toHaveLength(1);
    const html = renderToStaticMarkup(<>{item}</>);
    expect(html).toContain("Compare checkpoints");
    expect(html).not.toMatch(/saved point/i);
  });
});
