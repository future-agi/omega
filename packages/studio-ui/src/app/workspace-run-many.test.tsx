// RED first: exercise the existing workspace hook, without importing the new sheet on the unchanged base.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClient } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import type { PresetControls } from "../presets/usePresets.js";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";
import { useWorkspaceActions, type WorkspaceActionsInput } from "./workspace-actions.js";

const { loadRunMany, loadSchemas } = vi.hoisted(() => ({ loadRunMany: vi.fn(), loadSchemas: vi.fn() }));
vi.mock("../runs/RunManySheet.js", async (original) => {
  loadRunMany();
  return original();
});
vi.mock("../schemas/SchemasSheet.js", async (original) => {
  loadSchemas();
  return original();
});
vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
const stream = vi.hoisted(() => ({ runs: {} as Record<string, { id: string; status: string }> }));
vi.mock("../changes/ProjectProvider.js", async (original) => {
  const { EMPTY_PROJECT_STORE } = await import("../changes/project-store.js");
  return { ...(await original<typeof import("../changes/ProjectProvider.js")>()),
    useProject: () => ({ ...EMPTY_PROJECT_STORE, project: { ...EMPTY_PROJECT_STORE.project, runs: stream.runs } }) };
});
vi.mock("./hooks.js", async (original) => ({ ...(await original<typeof import("./hooks.js")>()), useMediaQuery: () => false }));
vi.mock("./useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: (): PresetControls => ({
  catalog: undefined, problem: undefined, chosen: null, ref: undefined, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(), write: connection.call
}) }));
vi.mock("../presets/PresetSheet.js", () => ({ PresetSheet: () => null }));
vi.mock("../run-options/RunOptionsSheet.js", () => ({ RunOptionsSheet: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ requestRailOpen: vi.fn() }));
vi.mock("../datasets/useDatasets.js", () => ({ useDatasetList: () => ({ state: "ready", value: { protocol: "studio-datasets/1", location: null, datasets: [] } }) }));
vi.mock("../datasets/DatasetsSheet.js", () => ({ DatasetsSheet: () => null }));

type Sent = { url: string; headers: Headers; body: { runs: Array<{ entry: string; input: unknown }> } };
let sent: Sent[] = [];
let replies: Array<() => Response> = [];
const ok = () => new Response(JSON.stringify({ runs: [{ id: "run-1", status: "queued" }, { id: "run-2", status: "queued" }] }), { status: 200 });
const fake: typeof fetch = async (url, init) => {
  sent.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Sent["body"] });
  return (replies.shift() ?? ok)();
};
const refusal = (status: number, message: string, details?: unknown) => () =>
  new Response(JSON.stringify({ error: { code: "invalid_request", message, ...(details === undefined ? {} : { details }) } }), { status });
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fake });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), info: undefined };
const messageSchema = { type: "object", properties: { message: { type: "string" } }, required: ["message"] } as const;
let input: WorkspaceActionsInput;
let host: ActionHost | undefined;
let opener: ((id: string) => void) | undefined;
type Opening = { open(id: string): void };
function Workspace() {
  const workspace = useWorkspaceActions(input);
  opener = (id) => (workspace as unknown as Opening).open(id);
  return <>{workspace.sheet}</>;
}
function mount(overrides: Record<string, unknown> = {}) {
  input = { ...input, ...overrides } as WorkspaceActionsInput;
  host?.unmount();
  host = new ActionHost(() => <Workspace />);
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);
const text = () => html().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
async function openSheet() {
  opener!("run-many"); host!.render();
  await vi.waitFor(async () => {
    await host!.settle();
    expect(controls(host!.tree, "run-many-inputs")).toHaveLength(1);
  });
}
async function start() { click(host!, "run-many-start"); await new Promise((done) => setTimeout(done, 20)); await host!.settle(); }
async function type(value: string) { change(host!, "run-many-inputs", value); host!.render(); await host!.settle(); }

beforeEach(() => {
  sent = []; replies = []; stream.runs = {};
  input = { entryId: "entry", agent: "Entry", graph: undefined, readOnly: false, canOpenRecord: true,
    openDrawer: vi.fn(), runAgain: vi.fn(), canListConversations: false, newConversation: undefined,
    runOptions: DEFAULT_RUN_OPTIONS, setRunOptions: vi.fn(), stateless: false, setStateless: vi.fn(),
    inputSchema: messageSchema, openRun: vi.fn() } as WorkspaceActionsInput;
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); });

describe("workspace Run several inputs", () => {
  it("loads each optional sheet only when opened", async () => {
    mount({ schemas: { state: "loading" } }); await host!.settle();
    expect(loadRunMany).not.toHaveBeenCalled();
    expect(loadSchemas).not.toHaveBeenCalled();
    await openSheet();
    expect(loadRunMany).toHaveBeenCalledTimes(1);
    expect(loadSchemas).not.toHaveBeenCalled();
    click(host!, "run-many-close");
    opener!("schemas"); host!.render();
    await vi.waitFor(async () => {
      await host!.settle();
      expect(controls(host!.tree, "schemas-loading")).toHaveLength(1);
    });
    expect(loadSchemas).toHaveBeenCalledTimes(1);
  });

  it("Run several inputs sends one batch of stateless runs and lists each run it started", async () => {
    mount(); await openSheet();
    await type("first\n\n second ");
    await start();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("http://studio.test/studio/v1/runs/batch");
    expect(sent[0]!.body).toEqual({ runs: [{ entry: "entry", input: { message: "first" } }, { entry: "entry", input: { message: "second" } }] });
    expect(sent[0]!.headers.get("idempotency-key")).toBeTruthy();
    expect(text()).toContain("Started 2 runs.");
    const rows = controls(host!.tree, "run-many-run");
    expect(rows.map((row) => (row.props as unknown as Record<string, unknown>)["data-run-id"])).toEqual(["run-1", "run-2"]);
    click(host!, "run-many-run", 1); await host!.settle();
    expect(input.openRun).toHaveBeenCalledWith("run-2");
    expect(controls(host!.tree, "run-many-inputs")).toHaveLength(0);
  });

  it("Run several inputs says how each run stands now, and still lists them when one was opened and the sheet is opened again", async () => {
    mount(); await openSheet();
    await type("first\nsecond");
    await start();
    const rows = () => controls(host!.tree, "run-many-run").map((row) => String(row.props.children).split(" · ").at(-1));
    expect(rows()).toEqual(["Queued", "Queued"]);
    stream.runs = { "run-1": { id: "run-1", status: "succeeded" }, "run-2": { id: "run-2", status: "waiting" } };
    host!.render();
    expect(rows()).toEqual(["Done", "Waiting for you"]);
    expect(text()).toContain("Started 2 runs. Now: 1 done, 1 waiting for you.");
    click(host!, "run-many-run", 0); await host!.settle();
    await openSheet();
    expect(rows()).toEqual(["Done", "Waiting for you"]);
    expect(controls(host!.tree, "run-many-start")).toHaveLength(0);
    // Another agent's sheet does not list them.
    mount({ entryId: "other" }); await openSheet();
    expect(rows()).toEqual([]);
  });

  it("Run several inputs names the input the server refused and retries with the same key", async () => {
    mount(); await openSheet();
    await type("one\ntwo");
    replies = [refusal(400, "input must be an object", { path: "$.runs[1].input" })];
    await start();
    expect(text()).toContain("Input 2: input must be an object. Nothing was started; fix that line and run again.");
    replies = [refusal(500, "boom")];
    await start();
    expect(text()).toContain("Some may have started already");
    await start();
    expect(sent).toHaveLength(3);
    expect(sent[1]!.headers.get("idempotency-key")).toBe(sent[2]!.headers.get("idempotency-key"));
    replies = [refusal(500, "boom")];
    await type("something else");
    await start();
    expect(sent).toHaveLength(4);
    expect(sent[3]!.headers.get("idempotency-key")).not.toBe(sent[2]!.headers.get("idempotency-key"));
  });

  it("Run several inputs refuses more than 100 lines and a non-JSON line for a form agent, sending nothing", async () => {
    mount(); await openSheet();
    await type(Array.from({ length: 101 }, (_, i) => `line ${i}`).join("\n"));
    expect(text()).toContain("Paste at most 100 inputs at once; this has 101.");
    expect(controls(host!.tree, "run-many-start")).toHaveLength(0);
    mount({ inputSchema: { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } } });
    await openSheet();
    await type('{"a":"x","b":1}\nnot json');
    expect(text()).toContain("Line 2 is not JSON.");
    expect(controls(host!.tree, "run-many-start")).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  const order = {
    type: "object", required: ["customer", "items"], properties: {
      customer: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      items: { type: "array", items: { type: "string" } }, note: { type: "string" }
    }
  };
  it.each([
    ["[1,2]", "Line 1: The input must be an object."],
    ['{"customer":"Nora"}', "Line 1: /customer must be an object. The input needs items."],
    ['{"customer":{"name":"Nora"},"items":["cup"]}\n\n{"customer":{"name":5},"items":[]}', "Line 3: /customer/name must be a string."],
    ["{}", "Line 1: The input needs customer. The input needs items."]
  ])("Run several inputs names what is wrong in a line the agent's fields refuse, and starts nothing: %s", async (lines, words) => {
    mount({ inputSchema: order }); await openSheet();
    expect(text()).toContain("Entry takes an object with customer, items, note (optional).");
    await type(lines);
    expect(text()).toContain(words);
    expect(controls(host!.tree, "run-many-start")).toHaveLength(0);
    await type('{"customer":{"name":"Nora"},"items":["cup"]}');
    await start();
    expect(sent.map((request) => request.body.runs)).toEqual([[{ entry: "entry", input: { customer: { name: "Nora" }, items: ["cup"] } }]]);
  });

  it("Run several inputs takes any JSON for an agent that declares no fields", async () => {
    mount({ inputSchema: null }); await openSheet();
    expect(controls(host!.tree, "run-many-takes")).toHaveLength(0);
    await type('[1,2]\n"three"');
    await start();
    expect(sent[0]!.body.runs.map((run) => run.input)).toEqual([[1, 2], "three"]);
  });
});
