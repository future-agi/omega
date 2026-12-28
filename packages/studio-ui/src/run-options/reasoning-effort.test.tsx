// Run settings' "Reasoning effort": offered only where the run's model takes one, with low, medium,
// high and a "not set" choice that sends nothing; the choice made there is what the run request carries.
// RED first: only symbols the unchanged base has are imported by name; the new decision is read off the module.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, controls } from "../presets/actions.test-helpers.js";
import type { PresetControls } from "../presets/usePresets.js";
import { entryRunBody } from "../threads/run-target.js";
import { useWorkspaceActions, type WorkspaceActionsInput } from "../app/workspace-actions.js";
import * as runOptionsModule from "./run-options.js";
import { DEFAULT_RUN_OPTIONS, runOptionsNote, type RunOptions } from "./run-options.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: { call: vi.fn(), info: undefined }, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("../app/hooks.js", async (original) => ({ ...(await original<typeof import("../app/hooks.js")>()), useMediaQuery: () => false }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 1 }) }));
vi.mock("../presets/usePresets.js", () => ({ usePresets: (): PresetControls => ({
  catalog: undefined, problem: undefined, chosen: null, ref: undefined, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(), write: vi.fn()
}) as unknown as PresetControls }));
vi.mock("../presets/PresetSheet.js", () => ({ PresetSheet: () => null }));
vi.mock("../threads/ThreadsRail.js", () => ({ requestRailOpen: vi.fn() }));
vi.mock("../datasets/useDatasets.js", () => ({ useDatasetList: () => ({ state: "ready", value: { protocol: "studio-datasets/1", location: null, datasets: [] } }) }));
vi.mock("../datasets/DatasetsSheet.js", () => ({ DatasetsSheet: () => null }));

let input: WorkspaceActionsInput;
let host: ActionHost | undefined;
let opener: ((id: string) => void) | undefined;
const setRunOptions = vi.fn<(next: RunOptions) => void>();
function Workspace() {
  const workspace = useWorkspaceActions(input);
  opener = (id) => (workspace as unknown as { open(id: string): void }).open(id);
  return <>{workspace.sheet}</>;
}
function openRunSettings(overrides: Record<string, unknown>): ActionHost {
  input = { ...input, ...overrides } as WorkspaceActionsInput;
  host?.unmount();
  host = new ActionHost(() => <Workspace />);
  opener!("run-settings");
  host.render();
  return host;
}
const html = () => renderToStaticMarkup(<>{host!.tree}</>);
const text = () => html().replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/&#x27;/g, "'");
function done(): void {
  const form = controls(host!.tree, "run-options-sheet")[0] as unknown as { props: { onSubmit: (event: { preventDefault(): void }) => void } };
  form.props.onSubmit({ preventDefault: () => undefined });
}

beforeEach(() => {
  setRunOptions.mockClear();
  vi.stubGlobal("document", { activeElement: null, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  input = {
    entryId: "entry", agent: "Entry", graph: undefined, readOnly: false, canOpenRecord: true, openDrawer: vi.fn(), runAgain: vi.fn(),
    canListConversations: false, newConversation: undefined, runOptions: DEFAULT_RUN_OPTIONS, setRunOptions, stateless: false, setStateless: vi.fn()
  };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("Run settings: Reasoning effort", () => {
  it("is offered for an openai: model, with low, medium, high and not set, and its help text", () => {
    openRunSettings({ reasoning: true });
    expect(html()).toContain('data-testid="option-reasoning-effort"');
    expect(text()).toContain("Reasoning effort");
    expect(text()).toContain("Sent as the run's reasoning effort. It overrides the agent's and the provider's. On Claude it turns thinking on: the answer may be longer, and a set temperature is not sent.");
    const options = [...html().matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((match) => [match[1], match[2]]);
    expect(options).toEqual(expect.arrayContaining([["", "Not set (agent or provider decides)"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]]));
  });

  it("is not offered where the model sends no reasoning effort", () => {
    openRunSettings({ reasoning: false });
    expect(html()).toContain('data-testid="run-options-sheet"');
    expect(html()).not.toContain("option-reasoning-effort");
    expect(text()).not.toContain("Reasoning effort");
  });

  it.each([
    ["openai:gpt-6.3-astra", true], ["anthropic:claude-opus-4-6", true], ["anthropic:claude-sonnet-4-6-20260217", true], ["anthropic:claude-sonnet-5-6", true],
    ["anthropic:claude-haiku-5", true], ["google:gemini-2.5-pro", true], ["google:gemini-3-flash", true], ["gemini:gemini-3.5-pro", true],
    // These answer a request with an effort with an error, or are not known to take one.
    ["anthropic:claude-opus-4-20250514", false], ["anthropic:claude-opus-4-5", false], ["anthropic:claude-3-7-sonnet-latest", false], ["google:gemini-2.0-flash", false],
    ["openai:gpt-4.1-mini", false], ["openai:gpt-4o", false], ["openai:chatgpt-4o-latest", false], ["openai:gpt-3.5-turbo", false], ["openai:gpt-5-chat-latest", false],
    ["openai:gpt-5", true], ["openai:gpt-5.4-mini", true], ["openai:o4-mini", true], ["openai:o3", true],
    ["mistral:mistral-large", false], ["ollama:llama3", false],
    // Google lists only low and high for the first, and no thinking levels, or not all three, for the others.
    ["google:gemini-3-pro-preview", false], ["gemini:gemini-3-pro-image-preview", false], ["google:gemini-2.5-flash-image", false],
    ["google:gemini-3.1-flash-lite-image", false], ["google:gemini-2.5-pro-preview-tts", false], ["google:gemini-3.1-pro-preview", true],
    // Claude on another host is not known to take one.
    ["openrouter:anthropic/claude-opus-4.6", false], ["bedrock:anthropic.claude-opus-4-6-v1", false], ["vertex:claude-opus-4-6", false]
  ])("is offered on %s: %s", (model, offered) => {
    expect(runOptionsModule.sendsReasoningEffort(model, [])).toBe(offered);
    expect(runOptionsModule.sendsReasoningEffort(undefined, [model, "openai:gpt-6.3-astra"])).toBe(offered);
    expect(runOptionsModule.sendsReasoningEffort("openai:gpt-6.3-astra", [], [model])).toBe(offered);
  });

  it("decides by the run's model: an openai: model shows it, one that takes none hides it", () => {
    const decide = (runOptionsModule as Record<string, unknown>).sendsReasoningEffort as ((chosen: string | undefined, agents: readonly string[]) => boolean) | undefined;
    expect(typeof decide).toBe("function");
    expect(decide!("openai:gpt-5", [])).toBe(true);
    expect(decide!(undefined, ["openai:gpt-5-mini"])).toBe(true);
    expect(decide!("anthropic:claude-sonnet-4-5", ["openai:gpt-5"])).toBe(false);
    expect(decide!(undefined, ["anthropic:claude-sonnet-4-5"])).toBe(false);
    expect(decide!(undefined, ["openai:gpt-5", "ollama:llama3"])).toBe(false);
    expect(decide!(undefined, [])).toBe(false);
  });

  it("a choice made there is kept at Done, and not set keeps none", () => {
    openRunSettings({ reasoning: true });
    expect(controls(host!.tree, "option-reasoning-effort")).toHaveLength(1);
    change(host!, "option-reasoning-effort", "high");
    done();
    expect(setRunOptions).toHaveBeenLastCalledWith(expect.objectContaining({ reasoningEffort: "high" }));
    openRunSettings({ reasoning: true, runOptions: { ...DEFAULT_RUN_OPTIONS, reasoningEffort: "high" } });
    change(host!, "option-reasoning-effort", "");
    done();
    expect(setRunOptions.mock.lastCall?.[0]).not.toHaveProperty("reasoningEffort");
  });

  it("the run request carries the chosen effort, and the note under Run says it", () => {
    const body = entryRunBody("entry", { message: "hi" }, { kind: "stateless" }, { reasoningEffort: "medium" } as never);
    expect(body).toMatchObject({ entry: "entry", reasoningEffort: "medium" });
    expect(entryRunBody("entry", { message: "hi" }, { kind: "stateless" }, {})).not.toHaveProperty("reasoningEffort");
    expect((runOptionsNote as (options: RunOptions, seedable: boolean, reasoning: boolean) => string | undefined)(
      { ...DEFAULT_RUN_OPTIONS, reasoningEffort: "high" } as RunOptions, false, true)).toBe("Reasoning effort high");
  });
});
