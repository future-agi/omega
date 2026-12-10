// Which assistant a listed run ran with, read by useRunAssistants. Two rules are tested here.
// Scope: an answer belongs to the connection (the server) that gave it, so two servers that list the same run id do not share answers.
// Cost: before this change a list of 40 runs made 40 reads of GET /studio/v1/runs/{id}, four at a time, for rows nobody looked at.
// The rule: a list row that carries `preset` ({ name, version }) is used as it is (0 reads); a row without it is read only while
// it is visible, with a cap of 12 reads for a list shown with no scrolling.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { ActionHost } from "./actions.test-helpers.js";
import { useRunAssistants } from "./run-assistants.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
const state = vi.hoisted(() => ({ connection: undefined as unknown }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: state.connection, epoch: 0, gate: { kind: "ready" } }) }));

const CREATED = "2026-11-19T10:00:00.000Z";
type Row = StudioRunListItem & { preset?: { name: string; version: number } };
const row = (id: string, extra: object = {}): Row => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: CREATED, updatedAt: CREATED, lastCheckpointId: null,
  threadId: null, entryId: "support", project: null, ...extra
});
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A server whose every run ran with `preset`; counts its GET /studio/v1/runs/{id} reads. */
function server(baseUrl: string, preset: string) {
  const reads: string[] = [];
  const fetch = async (input: string): Promise<Response> => {
    const found = /^\/studio\/v1\/runs\/([^/]+)$/.exec(new URL(input).pathname);
    if (found === null) return json(404, { error: { code: "not_found", message: "no" } });
    reads.push(found[1]!);
    return json(200, { ...row(found[1]!), steps: [], output: null, preset: { id: "p", name: preset, version: 1 } });
  };
  const client = new StudioClient({ baseUrl, token: "fixture-only", fetch });
  return { reads, connection: { call: <T,>(work: (c: StudioClient) => Promise<T>) => work(client), get info() { return {}; } } };
}

let host: ActionHost | undefined;
let seen: ReadonlyMap<string, { name: string; version: number } | null> = new Map();
async function mount(runs: readonly Row[]) {
  const Probe = () => { seen = useRunAssistants(runs); return null; };
  host = new ActionHost(() => <Probe />);
  for (let i = 0; i < 40; i++) await host.settle();
}
beforeEach(() => { seen = new Map(); });
afterEach(() => { host?.unmount(); host = undefined; });

describe("run assistants are scoped to a connection", () => {
  it("does not hand one server's answer for a run id to another server that lists the same id", async () => {
    const first = server("http://one.test", "Alpha"), second = server("http://two.test", "Beta");
    const runs = [row("shared_run_id_0001")];
    state.connection = first.connection;
    await mount(runs);
    expect(seen.get("shared_run_id_0001")).toEqual({ name: "Alpha", version: 1 });
    host!.unmount();
    state.connection = second.connection;
    await mount(runs);
    expect(second.reads).toEqual(["shared_run_id_0001"]);
    expect(seen.get("shared_run_id_0001")).toEqual({ name: "Beta", version: 1 });
  });
});

describe("run assistants cost", () => {
  const forty = (prefix: string, extra: (index: number) => object = () => ({})) => Array.from({ length: 40 }, (_, i) => row(`${prefix}_${String(i).padStart(2, "0")}`, extra(i)));
  it("reads at most 12 runs for 40 rows shown without scrolling (before: 40 reads, 4 at a time)", async () => {
    const one = server("http://three.test", "Gamma");
    state.connection = one.connection;
    await mount(forty("plain_list"));
    expect(one.reads.length).toBeLessThanOrEqual(12);
  });
  it("reads nothing when the list rows carry their preset, and shows it", async () => {
    const one = server("http://four.test", "Delta");
    state.connection = one.connection;
    await mount(forty("carried_list", () => ({ preset: { name: "Carried", version: 3 } })));
    expect(one.reads).toHaveLength(0);
    expect(seen.get("carried_list_00")).toEqual({ name: "Carried", version: 3 });
    expect(seen.get("carried_list_39")).toEqual({ name: "Carried", version: 3 });
  });
});
