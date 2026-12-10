// The Runs sheet says what a channel run was: a Slack retry that ran once, one that dropped duplicate deliveries, or one held
// while the deployment was stopped. The words come from the run's recorded metadata; a run without it shows none.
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
  updatedAt: "2026-11-19T10:00:01.000Z", lastCheckpointId: null, threadId: "thread-1", entryId: "desk", project: null
});
const held = { admittedAt: "2026-11-19T10:00:00.000Z", heldAt: "2026-11-19T10:00:01.000Z", releasedAt: "2026-11-19T10:05:00.000Z" };
const views: Record<string, unknown> = {
  run_plain_aaaa1111: { id: "run_plain_aaaa1111", steps: [], checkpoints: [], metadata: { channelStartedBy: { channel: "Slack", userId: "U1" } } },
  run_retry_bbbb2222: { id: "run_retry_bbbb2222", steps: [], checkpoints: [], metadata: { channelDelivery: { slackRetry: 1 } } },
  run_dupes_cccc3333: { id: "run_dupes_cccc3333", steps: [], checkpoints: [], metadata: { channelDelivery: { duplicatesDropped: 1 } } },
  run_held_dddd4444: { id: "run_held_dddd4444", steps: [], checkpoints: [], metadata: { channelHeldByStop: held } }
};
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.pathname === "/studio/v1/runs") return json({ runs: Object.keys(views).map(item), total: 4, nextOffset: null });
  const one = /^\/studio\/v1\/runs\/([^/]+)$/.exec(url.pathname);
  if (one !== null && Object.hasOwn(views, decodeURIComponent(one[1]!))) return json(views[decodeURIComponent(one[1]!)]);
  return json({ error: { code: "not_found", message: "Not in this fixture" } }, 404);
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });

describe("Runs sheet: channel run role", () => {
  it("labels a retry, a run that dropped duplicates and a held run, and leaves a plain run bare", async () => {
    host = new ActionHost(() => <RunsSheet close={() => undefined} />);
    await host.settle(); await host.settle();
    const text = (node: unknown) => renderToStaticMarkup(<>{node}</>).replace(/<[^>]*>/g, "").replace(/<!-- -->/g, "");
    const rows = controls(host.tree, "runs-row").map((node) => text(node));
    expect(rows).toHaveLength(4);
    const has = (words: string) => rows.filter((row) => row.includes(words));
    expect(has("Slack retry 1 · ran once")).toHaveLength(1);
    expect(has("1 duplicate delivery dropped")).toHaveLength(1);
    expect(has("Held while the deployment was stopped · ran after resume")).toHaveLength(1);
    expect(rows.filter((row) => /retry|duplicate|Held/.test(row))).toHaveLength(3);
  });
});
