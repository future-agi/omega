// @vitest-environment jsdom
// The model for the next run is chosen in Run settings, with the other settings for the next turns; the composer's foot carries the
// assistant and the project instead. Deterministic component interaction against a fake connection; not browser evidence.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RUN_OPTIONS } from "../run-options/run-options.js";

const ENTRY = "support";
const catalog = {
  protocol: "studio-presets/1", entryId: ENTRY, defaultPresetId: null, presets: [],
  options: { agents: [{ nodeId: "agent", agentId: "agent", model: "source-model", instructions: "x", tools: [], inline: false }], contextSchema: null, nodes: [], problems: [] }
};
vi.mock("../connection/ConnectionProvider.js", async (original) => {
  const actual = await original<typeof import("../connection/ConnectionProvider.js")>();
  const { api: real } = await import("../projects/projects.test-helpers.js");
  const client = Object.assign(Object.create(real), {
    presets: async () => catalog,
    send: async () => ({ models: [
      { id: "local:a", provider: "local", displayName: "Model A", available: true },
      { id: "local:b", provider: "local", displayName: "Model B", available: true }
    ] }),
    getThread: async () => ({})
  });
  const info = { server: { name: "omega dev" }, capabilities: ["presets"], store: { deletesRuns: true } };
  const connection = { get info() { return info; }, call: <T,>(work: (c: typeof client) => Promise<T>) => work(client) };
  const value = { connection, epoch: 1, gate: { kind: "ready", info } };
  return { ...actual, useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("../datasets/useDatasets.js", () => ({ useDatasetList: () => ({ state: "loading" }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let unmount: (() => void) | undefined;
afterEach(() => { unmount?.(); unmount = undefined; });

describe("the model choice in Run settings", () => {
  it("lists the entry's models in the Run settings sheet that the workspace opens", async () => {
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { useWorkspaceActions } = await import("./workspace-actions.js");
    function Probe() {
      const workspace = useWorkspaceActions({
        entryId: ENTRY, agent: "Support", graph: undefined, readOnly: false, canOpenRecord: false, openDrawer() {}, runAgain() {},
        canListConversations: false, newConversation: undefined, runOptions: DEFAULT_RUN_OPTIONS, setRunOptions() {}, stateless: false, setStateless() {}
      });
      return createElement("div", null, createElement("button", { "data-testid": "open", onClick: () => workspace.open("run-settings") }, "open"), workspace.sheet);
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    unmount = () => { act(() => root.unmount()); host.remove(); };
    await act(async () => root.render(createElement(Probe)));
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="open"]')!.click(); });
    for (let turn = 0; turn < 4; turn++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const sheet = host.querySelector('[data-testid="run-options-sheet"]');
    expect(sheet, "the Run settings sheet").not.toBeNull();
    const texts = [...sheet!.querySelectorAll("select")].flatMap((select) => [...select.options].map((option) => option.textContent ?? ""));
    expect(texts).toContain("Model A");
    expect(texts).toContain("Model B");
  });
});
