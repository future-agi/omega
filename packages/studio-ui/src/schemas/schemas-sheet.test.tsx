// RED first. The Schemas sheet is reached only through the workspace actions (the ⋯ menu), fed by the entry's one
// schemas read; each test fails by name until the sheet exists.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioEntrySchemas } from "@omega/studio-protocol/client";
import type { Loaded } from "../app/hooks.js";
import { useWorkspaceActions, type WorkspaceActionsInput } from "../app/workspace-actions.js";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import type { PresetControls } from "../presets/usePresets.js";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: { call: fetchGuard }, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => false }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: (): PresetControls => ({
  catalog: undefined, problem: undefined, chosen: null, ref: undefined, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(), write: vi.fn()
}) }));
vi.mock("../presets/PresetSheet.js", () => ({ PresetSheet: () => null }));
vi.mock("../run-options/RunOptionsSheet.js", () => ({ RunOptionsSheet: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ requestRailOpen: vi.fn() }));
vi.mock("../datasets/useDatasets.js", () => ({ useDatasetList: () => ({ state: "ready", value: { protocol: "studio-datasets/1", location: null, datasets: [] } }) }));
vi.mock("../datasets/DatasetsSheet.js", () => ({ DatasetsSheet: () => null }));
vi.mock("../evaluators/EvaluatorsSheet.js", async (original) => ({ ...(await original<typeof import("../evaluators/EvaluatorsSheet.js")>()), EvaluatorsSheet: () => null }));
vi.mock("../memory/KeyedStoreSheet.js", async (original) => ({ ...(await original<typeof import("../memory/KeyedStoreSheet.js")>()), KeyedStoreSheet: () => null }));

// The sheet reads what the page already loaded: any request through the connection is a second fetch.
const reads = vi.hoisted(() => ({ count: 0 }));
function fetchGuard(): Promise<never> { reads.count += 1; return Promise.reject(new Error("the Schemas sheet must not fetch")); }

const declared = (schema: object) => ({ source: "manifest" as const, schema: schema as StudioEntrySchemas["input"] extends infer T ? T extends { schema: infer S } ? S : never : never });
const INPUT = {
  type: "object", required: ["message"], description: "What the agent is asked.",
  properties: { message: { type: "string", description: "The question text." }, tone: { type: "string", enum: ["warm", "brief"] } }
};
const OUTPUT = { type: "object", properties: { answer: { type: "string" } } };
const STATE = { type: "object", properties: { turns: { type: "integer", description: "Turns so far." } } };
const CONFIG = { type: "object", properties: { temperature: { type: "number" } } };
const CONTEXT = { type: "object", required: ["user_id"], properties: { user_id: { type: "string" } } };

const base = { protocol: "studio-schemas/1" as const, entryId: "entry", tools: [] };
const allPresent: Loaded<StudioEntrySchemas> = { state: "ready", value: { ...base, input: declared(INPUT), output: declared(OUTPUT), state: declared(STATE),
  config: declared(CONFIG), context: declared(CONTEXT) } };
const someAbsent: Loaded<StudioEntrySchemas> = { state: "ready", value: { ...base, input: declared(INPUT), output: null, state: null } };

let host: ActionHost | undefined;
const writeText = vi.fn(async (_text: string) => undefined);
beforeEach(() => {
  reads.count = 0; writeText.mockClear();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal("document", { addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelector: () => null, getElementById: () => null });
});
afterEach(() => { host?.unmount(); host = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function open(schemas: Loaded<StudioEntrySchemas> | undefined): Promise<ActionHost> {
  const input: WorkspaceActionsInput = { entryId: "entry", agent: "Entry", graph: undefined, readOnly: false, canOpenRecord: true,
    openDrawer: vi.fn(), runAgain: vi.fn(), canListConversations: false, newConversation: undefined,
    runOptions: DEFAULT_RUN_OPTIONS, setRunOptions: vi.fn(), stateless: false, setStateless: vi.fn(), ...(schemas === undefined ? {} : { schemas }) };
  function Workspace() {
    const workspace = useWorkspaceActions(input);
    return <><nav>{workspace.actions.map((action) => <button type="button" key={action.id} data-testid="workspace-action"
      onClick={() => { void action.select("run"); }}>{action.label}</button>)}</nav>{workspace.sheet}</>;
  }
  host = new ActionHost(() => <Workspace />);
  const labels = controls(host.tree, "workspace-action").map((control) => control.props.children);
  expect(labels, "the ⋯ menu offers Schemas…").toContain("Schemas…");
  click(host, "workspace-action", labels.indexOf("Schemas…"));
  await vi.dynamicImportSettled();
  await host.settle();
  return host;
}
const html = () => renderToStaticMarkup(host!.tree);

describe("Schemas sheet", () => {
  it("shows one section per declared schema, with names, types, required markers and descriptions", async () => {
    await open(allPresent);
    const markup = html();
    expect(markup).toContain('aria-label="Schemas"');
    for (const name of ["Input", "Output", "State", "Config", "Context"]) expect(markup).toContain(`>${name}</h3>`);
    for (const word of ["message", "tone", "answer", "turns", "temperature", "user_id", "The question text.", "Turns so far.", "What the agent is asked."]) {
      expect(markup).toContain(word);
    }
    expect(markup).toContain("required");
    expect(markup).toContain("string");
    expect(markup).toContain("integer");
    expect(markup).not.toContain("does not declare");
    expect(reads.count).toBe(0);
  });

  it("each property is a collapsible node, reachable by keyboard", async () => {
    await open(allPresent);
    expect(html()).toMatch(/<details[^>]*>\s*<summary/);
  });

  it("says once, calmly, which schemas the agent does not declare", async () => {
    await open(someAbsent);
    const markup = html();
    expect(markup).toContain("This agent does not declare a state schema");
    expect(markup).toContain("This agent does not declare an output schema");
    expect(markup).toContain("This agent does not declare a config schema");
    expect(markup).toContain("This agent does not declare a context schema");
    expect(markup).not.toContain("This agent does not declare an input schema");
    expect(controls(host!.tree, "schema-copy")).toHaveLength(1);
  });

  it("copies a schema's JSON, and only that schema's", async () => {
    await open(allPresent);
    expect(controls(host!.tree, "schema-copy")).toHaveLength(5);
    click(host!, "schema-copy", 1); await host!.settle();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(OUTPUT, null, 2));
    expect(html()).toContain("Copied");
  });

  it("waits on the page's read and says so when it failed, without a second request", async () => {
    await open({ state: "loading" });
    expect(html()).toContain("Reading the schemas…");
    host!.unmount();
    await open({ state: "failed", message: "boom" });
    expect(html()).toContain("The schemas could not be read (boom).");
    expect(reads.count).toBe(0);
  });
});
