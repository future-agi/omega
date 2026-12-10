// Runs sheet rows name the assistant a run ran with (read from GET /studio/v1/runs/{id}); a run the server does not mark with deletedProject
// has no was-in line, whatever an older page kept in this browser.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem } from "@omega/studio-protocol/client";
import { RunsSheet } from "./RunsSheet.js";
import { forgetSweptWasIn } from "../projects/was-in.js";
import { activeAccount } from "../connection/account.js";
import { ActionHost } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }), useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../interrupts/drawer-events.js", async (original) => ({ ...(await original<typeof import("../interrupts/drawer-events.js")>()), openStudioDrawer: vi.fn() }));

const CREATED = "2026-11-19T10:00:00.000Z";
const run = (id: string, extra: Partial<StudioRunListItem> = {}): StudioRunListItem => ({
  id, workflowId: "wf-a", traceId: `trace-${id}`, status: "succeeded", createdAt: CREATED, updatedAt: CREATED, lastCheckpointId: null, threadId: null, entryId: "support", project: null, ...extra
});
const withPreset = run("assist_with_aaaa1111"), plain = run("assist_plain_bbbb2222"), noEntry = run("assist_none_cccc3333", { entryId: null }), inProject = run("assist_proj_dddd4444", { project: "proj_1" });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const view = (item: StudioRunListItem, extra: object = {}) => ({ ...item, steps: [], output: null, ...extra });
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  if (url.pathname === "/studio/v1/runs") return json(200, { runs: [withPreset, plain, noEntry, inProject], total: 4, nextOffset: null });
  if (url.pathname === `/studio/v1/runs/${withPreset.id}`) return json(200, view(withPreset, { preset: { id: "p1", name: "Polite support", version: 2 } }));
  if (url.pathname === `/studio/v1/runs/${plain.id}`) return json(200, view(plain));
  if (url.pathname === `/studio/v1/runs/${noEntry.id}`) return json(200, view(noEntry));
  if (url.pathname === `/studio/v1/runs/${inProject.id}`) return json(200, view(inProject));
  if (url.pathname === "/studio/v1/entries") return json(200, { entries: [{ id: "support", kind: "graph", label: "Support" }] });
  return json(404, { error: { code: "not_found", message: "no" } });
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
async function mount() {
  host = new ActionHost(() => <RunsSheet close={vi.fn()} />);
  for (let i = 0; i < 10; i++) await host.settle();
}
const markup = () => renderToStaticMarkup(host!.tree);
const texts = (testId: string) => [...markup().matchAll(new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`, "g"))].map((m) => m[1]!.replace(/&#x27;/g, "'"));
const storage = new Map<string, string>();
const stubStorage = () => vi.stubGlobal("window", { localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); },
  removeItem: (k: string) => { storage.delete(k); }, get length() { return storage.size; }, key: (i: number) => [...storage.keys()][i] ?? null } });
/** A note an older page kept in this browser for a run of a deleted project (projects/was-in.ts does not read it). */
const oldNote = (runId: string, name: string) => storage.set(`omega.studio.runs-was-in@${activeAccount()}`, JSON.stringify({ [runId]: name }));

beforeEach(() => { storage.clear(); forgetSweptWasIn(); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Runs sheet assistant on each row", () => {
  it("names the assistant of a run with a preset, and the graph's own assistant by the entry's display name otherwise", async () => {
    await mount();
    expect(texts("runs-row-assistant")).toEqual(["Agent: Polite support (v2)", "Agent: Support's own agent", "Agent: Support's own agent"]);
  });
  it("shows nothing for a run with no entry", async () => {
    await mount();
    expect(texts("runs-row-assistant")).toHaveLength(3);
  });
  it("does not name a project from an older page's note for a run the server does not mark, and removes the note", async () => {
    stubStorage();
    oldNote(plain.id, "Triage");
    await mount();
    expect(texts("runs-row-was-in")).toHaveLength(0);
    expect(markup()).not.toContain("Triage");
    expect(storage.size).toBe(0);
  });
  it("does not add the was-in line to a run that is in a project", async () => {
    stubStorage();
    oldNote(inProject.id, "Triage");
    await mount();
    expect(texts("runs-row-was-in")).toHaveLength(0);
  });
});
