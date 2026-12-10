// A LangGraph bridge entry's configurable values in the settings editor: a free-form JSON box, shown whenever the entry
// accepts configurable (with or without a context schema), checked as the server checks it, saved into the preset.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioPreset, StudioPresetConfig, StudioPresetOptions } from "@omega/studio-protocol/client";
import { ActionHost, change, controls } from "./actions.test-helpers.js";
import { PresetEditor } from "./PresetEditor.js";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./AgentFields.js", () => ({ AgentFields: () => null }));
const api = vi.hoisted(() => ({
  createPreset: vi.fn<StudioClient["createPreset"]>(),
  createPresetVersion: vi.fn<StudioClient["createPresetVersion"]>()
}));
vi.mock("./usePresets.js", () => ({
  usePresets: () => ({ write: <T,>(call: (client: typeof api) => Promise<T>) => call(api) })
}));

const bridge: StudioPresetOptions = { agents: [], nodes: [], problems: [], contextSchema: null, bridgeConfigurable: true };
const native: StudioPresetOptions = { agents: [], nodes: [], problems: [], contextSchema: null };
const contextSchema = { type: "object", properties: { label: { type: "string" } } };
function saved(config: StudioPresetConfig): StudioPreset {
  return {
    id: "setting-1", entryId: "entry", name: "Graph settings", description: null, incarnation: "setting-1-incarnation", activeVersion: 1, latestVersion: 1,
    default: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    versions: [{ version: 1, config, createdAt: "2026-01-01T00:00:00Z", note: null, name: "Graph settings", description: null, entryId: "entry" }]
  };
}

type Props = { value?: unknown; children?: unknown; onSubmit?: (event: { preventDefault: () => void }) => void; disabled?: boolean };
let host: ActionHost | undefined;
const one = (id: string) => controls(host!.tree, id)[0] as ReactElement<Props> | undefined;
function open(options: StudioPresetOptions, existing?: StudioPreset) {
  host = new ActionHost(() => <PresetEditor entryId="entry" options={options} {...(existing === undefined ? {} : { preset: existing })} done={() => undefined} />);
  if (existing === undefined) change(host, "preset-name", "Graph settings");
}
function submit() { one("preset-editor")!.props.onSubmit!({ preventDefault: vi.fn() }); host!.render(); }
const html = () => renderToStaticMarkup(host!.tree);

beforeEach(() => {
  api.createPreset.mockReset().mockResolvedValue(saved({}));
  api.createPresetVersion.mockReset().mockResolvedValue(saved({}));
});
afterEach(() => { host?.unmount(); host = undefined; });

describe("configurable editor for a LangGraph bridge entry", () => {
  it("offers a Configurable JSON box on a bridge entry with no context schema, and none on a native entry", () => {
    open(bridge);
    expect(one("preset-configurable")).toBeDefined();
    expect(html()).toContain("Configurable");
    expect(one("preset-context")).toBeUndefined();
    host!.unmount();
    open(native);
    expect(one("preset-configurable")).toBeUndefined();
    host!.unmount();
    open({ ...bridge, contextSchema });
    expect(one("preset-configurable")).toBeDefined();
    expect(one("preset-context-editor")).toBeDefined();
  });

  it("saves a new setting carrying the configurable values", async () => {
    open(bridge);
    change(host!, "preset-configurable", '{ "model": "large", "user_id": "demo", "retries": 2 }');
    submit(); await host!.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith("entry", {
      name: "Graph settings", config: { configurable: { model: "large", user_id: "demo", retries: 2 } }
    });
  });

  it("shows a saved version's configurable values and saves the edit as the next version, keeping its context", async () => {
    const existing = saved({ configurable: { model: "small", user_id: "demo" }, context: { label: "A" } });
    open({ ...bridge, contextSchema }, existing);
    expect(JSON.parse(String(one("preset-configurable")!.props.value))).toEqual({ model: "small", user_id: "demo" });
    change(host!, "preset-configurable", '{"model":"large","user_id":"demo"}');
    submit(); await host!.settle();
    expect(api.createPresetVersion).toHaveBeenCalledExactlyOnceWith("setting-1", {
      config: { configurable: { model: "large", user_id: "demo" }, context: { label: "A" } }
    });
  });

  it("clearing the box saves the next version without configurable", async () => {
    open(bridge, saved({ configurable: { model: "small" } }));
    change(host!, "preset-configurable", "");
    submit(); await host!.settle();
    expect(api.createPresetVersion.mock.calls[0]![1].config).toEqual({});
  });

  it("keeps an empty object as an empty override", async () => {
    open(bridge);
    change(host!, "preset-configurable", "{}");
    submit(); await host!.settle();
    expect(api.createPreset.mock.calls[0]![1].config).toEqual({ configurable: {} });
  });

  it.each([
    ["not JSON", "{", "Configurable is not JSON."],
    ["an array", "[1]", "Configurable must be a JSON object."],
    ["a reserved key", '{"thread_id":"t"}', "without reserved keys"],
    ["a double-underscore key", '{"__internal":1}', "without reserved keys"],
    ["over 64 KiB", JSON.stringify({ value: "x".repeat(65536) }), "at most 64 KiB"]
  ])("shows no Save while the box holds %s, and says why", (_name, text, why) => {
    open(bridge);
    change(host!, "preset-configurable", text);
    expect(one("preset-save")).toBeUndefined();
    expect(one("preset-configurable-problem")?.props.children).toEqual(expect.stringContaining(why));
    expect(controls(host!.tree, "preset-save").filter((control) => (control.props as Props).disabled === true)).toHaveLength(0);
    change(host!, "preset-configurable", '{"model":"large"}');
    expect(one("preset-save")).toBeDefined();
    expect(one("preset-configurable-problem")).toBeUndefined();
  });

  it("accepts a value at exactly the server's 64 KiB limit", () => {
    open(bridge);
    const padding = 65536 - JSON.stringify({ value: "" }).length;
    change(host!, "preset-configurable", JSON.stringify({ value: "x".repeat(padding) }));
    expect(one("preset-configurable-problem")).toBeUndefined();
    expect(one("preset-save")).toBeDefined();
  });

  it("shows Save on an edit only once the configuration changed", () => {
    open(bridge, saved({ configurable: { model: "small" } }));
    expect(one("preset-save")).toBeUndefined();
    change(host!, "preset-configurable", '{"model":"large"}');
    expect(one("preset-save")).toBeDefined();
    change(host!, "preset-configurable", '{\n  "model": "small"\n}');
    expect(one("preset-save")).toBeUndefined();
  });
});

describe("configurable editor review repairs", () => {
  it("an untouched next version of a setting with empty instructions shows no Save", () => {
    open(bridge, saved({ instructions: "", configurable: { model: "small" } }));
    expect(one("preset-save")).toBeUndefined();
    expect(one("preset-unchanged")).toBeDefined();
  });

  it("a context field problem is said once, by the field, not again under Save", () => {
    open({ ...bridge, contextSchema: { type: "object", properties: { attempts: { type: "integer", title: "Attempts" } } } });
    const input = nodesOf(host!.tree).find((node) => node.props["data-field"] === "/preset-context/attempts")!;
    input.props.onChange!({ target: { value: "abc", checked: false } }); host!.render();
    expect(one("preset-save")).toBeUndefined();
    expect(controls(host!.tree, "preset-problem")).toHaveLength(0);
  });

  it("a note alone is a change: Save shows once a note is written on an unchanged edit", async () => {
    open(bridge, saved({ configurable: { model: "small" } }));
    expect(one("preset-save")).toBeUndefined();
    change(host!, "preset-note", "Why this version");
    expect(one("preset-save")).toBeDefined();
    expect(one("preset-unchanged")).toBeUndefined();
    submit(); await host!.settle();
    expect(api.createPresetVersion).toHaveBeenCalledExactlyOnceWith("setting-1", { config: { configurable: { model: "small" } }, note: "Why this version" });
  });

  it("after a rollback (active below latest) the active version can be saved again as the newest", () => {
    const rolled: StudioPreset = { ...saved({ configurable: { model: "small" } }), activeVersion: 1, latestVersion: 2,
      versions: [...saved({ configurable: { model: "small" } }).versions, { version: 2, config: { configurable: { model: "large" } }, createdAt: "2026-01-02T00:00:00Z", note: null, name: "Graph settings", description: null, entryId: "entry" }] };
    open(bridge, rolled);
    expect(one("preset-save")).toBeDefined();
    expect(one("preset-unchanged")).toBeUndefined();
  });

  it("links the box to the reason it cannot be saved", () => {
    open(bridge);
    change(host!, "preset-configurable", "{");
    const box = one("preset-configurable") as ReactElement<{ "aria-describedby"?: string }>;
    const reason = one("preset-configurable-problem") as ReactElement<{ id?: string }>;
    expect(reason.props.id).toBeDefined();
    expect(box.props["aria-describedby"]).toBe(reason.props.id);
  });
});

type FieldNode = ReactElement<{ children?: ReactNode; "data-field"?: string; onChange?: (event: { target: { value: string; checked: boolean } }) => void }>;
function nodesOf(node: ReactNode): FieldNode[] {
  return Children.toArray(node).flatMap((child) => isValidElement(child) ? [child as FieldNode, ...nodesOf((child as FieldNode).props.children)] : []);
}
