// "Open a deployment thread…" for a caller whose list (info.caller.may) refuses what the import needs: the server's importThread
// decides it as a new conversation (threads:create) and as the runs it carries (runs:create), so the rail's link is off up front in
// the one refused-control pattern with the first reason, and a 403 that still comes back on the import reads in the role's voice
// (refusedOnAttempt) rather than as the server's raw message. Real components in the Node-only host; unit evidence only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCallerAbility, StudioInfo, StudioThread } from "@omega/studio-protocol/client";
import type { useConnection } from "../connection/ConnectionProvider.js";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { ImportThreadAction } from "./ImportThread.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => context, useConnection: () => context }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const LOCAL = "http://127.0.0.1:4190";
const DEPLOY = "https://agent.example.test";
const KEY = "deploymentKeyFixture_0123456789abcdefghijkl";
const LINK = `${DEPLOY}/#t=${KEY}&/t/thread_remote`;
const SERVER_SAYS = "Imports are for editors.";
let may: StudioCallerAbility[] = [];
const info = (): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "test" },
  project: { name: "support", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: [],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" },
  docs: { openapi: null, html: null }, limits: { maxBodyBytes: 200000, outputTruncationBytes: false }, caller: { name: "Vera Viewer", kind: "user", may }
});
const thread: StudioThread = {
  id: "thread_remote", entryId: "support", name: "Refund question", metadata: {}, status: "idle", runs: [], runCount: 1,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-16T00:00:00Z", updatedAt: "2026-11-16T00:00:00Z"
};
const checkpoint = { id: "c0", phase: "after_superstep", superstep: 0, createdAt: "2026-11-16T00:00:00Z",
  completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: [], state: {} };
const body = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

let context: ReturnType<typeof useConnection>;
let host: ActionHost | undefined;
let posts = 0;
const http = vi.fn<typeof fetch>();
async function flush() { for (let i = 0; i < 8; i++) { await new Promise((done) => setTimeout(done, 0)); await host!.settle(); } }
async function connect(abilities: StudioCallerAbility[]) {
  may = abilities;
  const connection = new StudioConnection(LOCAL, "local-key-fixture");
  expect((await connection.probe()).kind).toBe("ready");
  context = { connection, epoch: connection.epoch, gate: connection.gate };
  host = new ActionHost(() => <ImportThreadAction navigate={vi.fn()} />);
  await host.settle();
}
const link = () => controls(host!.tree, "thread-import-open")[0]!.props as Record<string, unknown>;

beforeEach(() => {
  posts = 0;
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    location: new URL(`${LOCAL}/#/e/support`), localStorage: { getItem: () => "open", setItem: vi.fn() }, matchMedia: () => ({ matches: true })
  }));
  http.mockReset();
  http.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.origin === LOCAL && url.pathname === "/studio/v1/info") return body(200, info());
    if (url.origin === LOCAL && init?.method === "POST") { posts++; return body(403, { error: { code: "forbidden", message: SERVER_SAYS } }); }
    if (url.origin === DEPLOY && url.pathname === "/studio/v1/info") return body(200, { ...info(), caller: undefined });
    if (url.origin === DEPLOY && url.pathname === "/studio/v1/threads/thread_remote") return body(200, thread);
    if (url.origin === DEPLOY && url.pathname.endsWith("/history")) return body(200, { order: "newest_first", items: [{ runId: "run_a", threadId: "thread_remote", checkpoint }], before: null });
    return body(404, { error: { code: "not_found", message: "no" } });
  });
  vi.stubGlobal("fetch", http);
});
afterEach(() => { context.connection.setLeaving(true); host?.unmount(); host = undefined; forgetRefusals(); vi.unstubAllGlobals(); });

describe("Open a deployment thread follows the caller's list", () => {
  it("is off for a caller refused new conversations, with the reason on its own line, and opens nothing", async () => {
    await connect(["runs:create", "run"]);
    const reason = CALLER_REFUSED_REASON["threads:create"];
    expect(link().disabled).toBe(true);
    expect(link()["data-refused"]).toBe("true");
    expect(link().title).toBe(reason);
    expect(controls(host!.tree, "refused-note").map((note) => (note.props as { className?: string; children?: unknown })))
      .toEqual([expect.objectContaining({ className: "quiet refused-note refused-line", children: reason })]);
    click(host!, "thread-import-open");
    await host!.settle();
    expect(controls(host!.tree, "import-thread")).toHaveLength(0);
  });

  it("is off for a caller refused the runs an import carries", async () => {
    await connect(["threads:create", "run"]);
    expect(link().disabled).toBe(true);
    expect(link().title).toBe(CALLER_REFUSED_REASON["runs:create"]);
  });

  it("is live for a caller allowed both, and a 403 on the import reads in the role's voice with the server's reason after it", async () => {
    await connect(["threads:create", "runs:create", "run"]);
    expect(link().disabled).toBe(false);
    expect(controls(host!.tree, "refused-note")).toHaveLength(0);
    click(host!, "thread-import-open");
    await flush();
    change(host!, "import-thread-link", LINK);
    click(host!, "import-thread-read");
    await flush();
    click(host!, "import-thread-confirm");
    await flush();
    expect(posts).toBe(1);
    const problem = controls(host!.tree, "import-thread-problem").map((control) => String(control.props.children));
    expect(problem).toEqual([`${CALLER_REFUSED_REASON["threads:create"]}. ${SERVER_SAYS}`]);
  });
});
