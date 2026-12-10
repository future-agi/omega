import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioInfo, StudioPreset, StudioPresetCatalog, StudioPresetConfig, StudioPresetOptions } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change, controls, type ControlProps } from "./actions.test-helpers.js";
import { PresetSheet } from "./PresetSheet.js";
import { PresetPicker } from "./PresetPicker.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"],
  server: { name: "omega dev", version: "test" },
  project: { name: "preset-project", source: "manifest", entries: 1, loadErrors: 0 },
  capabilities: ["presets", "source-edit"],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const options: StudioPresetOptions = {
  agents: [{ nodeId: "support", agentId: "support-agent", model: "source-model", instructions: "Source instructions", tools: ["lookup", "search"], inline: false }],
  contextSchema: { type: "object", properties: { customer: { oneOf: [{ type: "string" }, { type: "null" }] } }, additionalProperties: true },
  nodes: [
    { nodeId: "support", schema: { type: "object", properties: { temperature: { type: "number" }, tone: { type: "string" } } } },
    { nodeId: "route", schema: { type: "object", properties: { attempts: { type: "integer" }, enabled: { type: "boolean" } } } }
  ],
  problems: []
};
const sourceTemplate: StudioPreset = {
  id: "source-setting", entryId: "entry", name: "Support", description: "Saved support settings", incarnation: "source-setting-incarnation",
  activeVersion: 2, latestVersion: 2, default: true,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z",
  versions: [
    { version: 1, createdAt: "2026-01-01T00:00:00Z", note: "Original configuration", name: "Support", description: "Saved support settings", entryId: "entry", config: {
      model: "original-model", instructions: "Keep every original instruction.\nIncluding this line.", tools: ["lookup"],
      context: { customer: "Original customer", attempts: 0, enabled: false, details: { note: null, tags: ["original", "saved"] } },
      metadata: { purpose: "support", nested: { preserve: true } },
      nodes: { support: { temperature: 0.25, tone: "warm" }, route: { attempts: 0, enabled: false } }
    } },
    { version: 2, createdAt: "2026-01-02T00:00:00Z", note: "Current configuration", name: "Support", description: "Saved support settings", entryId: "entry", config: {
      model: "active-model", instructions: "Use the active instructions instead.", tools: [],
      context: { customer: "Active customer", attempts: 3, enabled: true, details: { note: "active", tags: [] } },
      metadata: { purpose: "active-support" }, nodes: { support: { temperature: 0.75, tone: "brief" } }
    } }
  ]
};

type Props = ControlProps & {
  "aria-label"?: string; "data-preset-id"?: string; "data-active-version"?: number; "data-tool"?: string;
  checked?: boolean; type?: string; onSubmit?: (event: { preventDefault: () => void }) => void;
};
function elements(node: ReactNode): ReactElement<Props>[] {
  return Children.toArray(node).flatMap((child) => isValidElement<Props>(child) ? [child, ...elements(child.props.children)] : []);
}
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return isValidElement<Props>(node) ? text(node.props.children) : "";
}
function buttons(node: ReactNode, label: string) {
  return elements(node).filter((element) => element.type === "button" && text(element) === label);
}
function button(node: ReactNode, label: string) {
  const found = buttons(node, label);
  expect(found, `one button named ${label}`).toHaveLength(1);
  return found[0]!;
}
function one(host: ActionHost, id: string) {
  const found = controls(host.tree, id);
  expect(found, `one ${id}`).toHaveLength(1);
  return found[0] as ReactElement<Props>;
}
function version(host: ActionHost, number: number) {
  const found = controls(host.tree, "preset-version").filter((row) => row.props["data-version"] === number);
  expect(found, `one saved v${number}`).toHaveLength(1);
  return found[0]!;
}
function press(host: ActionHost, control: ReactElement<Props>) {
  expect(control.props.disabled).not.toBe(true);
  expect(control.props.onClick).toBeTypeOf("function");
  control.props.onClick!(); host.render();
}
function duplicate(host: ActionHost, number: number) { press(host, button(version(host, number), "Duplicate")); }
function submit(host: ActionHost) {
  const form = one(host, "preset-editor");
  expect(form.type).toBe("form");
  expect(form.props.onSubmit).toBeTypeOf("function");
  form.props.onSubmit!({ preventDefault: vi.fn() }); host.render();
}
async function unexpected(): Promise<never> { throw new Error("Unexpected write"); }
const network = vi.fn(async (): Promise<Response> => { throw new Error("Unexpected network request"); });
const hosts: ActionHost[] = [];
let sequence = 0;

beforeEach(() => {
  network.mockClear();
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); } }
  });
  vi.stubGlobal("document", { activeElement: null });
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  for (const host of hosts.splice(0)) host.unmount();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function mount(capabilities: readonly string[] = info.capabilities, presetOptions = options, template = sourceTemplate) {
  const entryId = `duplicate-entry-${++sequence}`;
  const source: StudioPreset = { ...structuredClone(template), entryId };
  const before = structuredClone(source);
  let catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: source.id, presets: [source], options: presetOptions
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  const api = {
    info: vi.spyOn(connection.api, "info").mockResolvedValue({ ...info, capabilities }),
    presets: vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog),
    createPreset: vi.spyOn(connection.api, "createPreset").mockImplementation(async (...[id, request]: Parameters<StudioClient["createPreset"]>): Promise<StudioPreset> => {
      const saved: StudioPreset = {
        id: "copied-setting", entryId: id, name: request.name ?? id, description: request.description ?? null, incarnation: "copied-setting-incarnation",
        activeVersion: 1, latestVersion: 1, default: request.default ?? false,
        createdAt: source.createdAt, updatedAt: source.createdAt,
        versions: [{ version: 1, config: structuredClone(request.config), createdAt: source.createdAt, note: request.note ?? null, name: request.name ?? id, description: request.description ?? null, entryId: id }]
      };
      catalog = { ...catalog, presets: [...catalog.presets, saved] };
      return saved;
    }),
    createPresetVersion: vi.spyOn(connection.api, "createPresetVersion").mockImplementation(unexpected),
    activatePresetVersion: vi.spyOn(connection.api, "activatePresetVersion").mockImplementation(unexpected),
    setDefaultPreset: vi.spyOn(connection.api, "setDefaultPreset").mockImplementation(unexpected),
    deletePreset: vi.spyOn(connection.api, "deletePreset").mockImplementation(unexpected),
    saveNodeSource: vi.spyOn(connection.api, "saveNodeSource").mockImplementation(unexpected),
    undoNodeSource: vi.spyOn(connection.api, "undoNodeSource").mockImplementation(unexpected)
  };
  const host = new ActionHost(() => <ConnectionProvider connection={connection}>
    <PresetSheet entryId={entryId} close={() => undefined} />
  </ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  expect(connection.gate.kind).toBe("ready");
  expect(one(host, "preset-detail").props["data-preset-id"]).toBe(source.id);
  expect(controls(host.tree, "preset-version")).toHaveLength(2);
  const unchanged = () => {
    expect(source).toEqual(before);
    expect(catalog.presets.find((item) => item.id === source.id)).toEqual(before);
    expect(catalog.defaultPresetId).toBe(source.id);
    for (const write of [api.createPresetVersion, api.activatePresetVersion, api.setDefaultPreset, api.deletePreset, api.saveNodeSource, api.undoNodeSource]) {
      expect(write).not.toHaveBeenCalled();
    }
    expect(network).not.toHaveBeenCalled();
  };
  const activeUnchanged = () => {
    expect(one(host, "preset-detail").props["data-active-version"]).toBe(2);
    expect(controls(version(host, 2), "preset-active")).toHaveLength(1);
    expect(controls(version(host, 1), "preset-active")).toHaveLength(0);
    unchanged();
  };
  return { host, connection, api, source, entryId, unchanged, activeUnchanged };
}

describe("duplicate a saved preset version", () => {
  it("offers Duplicate on every version, including inactive v1", async () => {
    const { host, api, activeUnchanged } = await mount();
    expect(buttons(host.tree, "Duplicate")).toHaveLength(2);
    for (const number of [1, 2]) expect(button(version(host, number), "Duplicate").props.disabled).not.toBe(true);
    expect(api.createPreset).not.toHaveBeenCalled();
    activeUnchanged();
  });

  it.each([1, 2])("opens the create form with the name and configuration from v%i", async (number) => {
    const { host, api, source, unchanged } = await mount();
    const config = source.versions.find((item) => item.version === number)!.config;
    duplicate(host, number);
    expect(one(host, "preset-editor").props["aria-label"]).toBe("New agent");
    expect(one(host, "preset-name").props.value).toBe("Support copy");
    expect(one(host, "preset-save").props.children).toBe("Save agent");
    expect(one(host, "preset-model").props.value).toBe(config.model);
    expect(one(host, "preset-instructions").props.value).toBe(config.instructions);
    expect(JSON.parse(String(one(host, "preset-context").props.value))).toEqual(config.context);
    expect(one(host, "preset-tools-all").props.checked).toBe(false);
    const selectedTools = controls(host.tree, "preset-tool") as ReactElement<Props>[];
    expect(selectedTools.filter((tool) => tool.props.checked).map((tool) => tool.props["data-tool"])).toEqual(config.tools);
    const defaultChoice = elements(host.tree).find((node) => node.type === "label" && text(node).includes("Make it the default"));
    expect(defaultChoice).toBeDefined();
    expect(elements(defaultChoice).find((node) => node.type === "input")?.props.checked).toBe(false);
    expect(api.createPreset).not.toHaveBeenCalled();
    unchanged();
  });

  it.each([1, 2])("creates a separate setting from v%i with the edited name and exact configuration", async (number) => {
    const { host, api, source, entryId, activeUnchanged, unchanged } = await mount();
    const expectedConfig = structuredClone(source.versions.find((item) => item.version === number)!.config);
    duplicate(host, number);
    change(host, "preset-name", "  Independent support  ");
    submit(host); await host.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith(entryId, { name: "Independent support", config: expectedConfig });
    expect(controls(host.tree, "preset-editor")).toHaveLength(0);
    unchanged();
    const sourceRow = (controls(host.tree, "preset-row") as ReactElement<Props>[]).find((row) => row.props["data-preset-id"] === source.id)!;
    press(host, sourceRow); await host.settle();
    activeUnchanged();
  });

  it("cancels edited fields without writing and opens another version with a fresh draft", async () => {
    const { host, api, source, activeUnchanged } = await mount();
    duplicate(host, 1);
    change(host, "preset-name", "Unsaved name");
    change(host, "preset-model", "unsaved-model");
    change(host, "preset-instructions", "Unsaved instructions");
    change(host, "preset-context", '{"customer":"Unsaved customer"}');
    press(host, button(host.tree, "Cancel")); await host.settle();
    expect(controls(host.tree, "preset-editor")).toHaveLength(0);
    expect(api.createPreset).not.toHaveBeenCalled();
    activeUnchanged();
    duplicate(host, 2);
    expect(one(host, "preset-name").props.value).toBe("Support copy");
    expect(one(host, "preset-model").props.value).toBe(source.versions[1]!.config.model);
    expect(JSON.parse(String(one(host, "preset-context").props.value))).toEqual(source.versions[1]!.config.context);
    press(host, button(host.tree, "Cancel")); await host.settle();
    expect(api.createPreset).not.toHaveBeenCalled();
    activeUnchanged();
  });

  it("preserves each agent's saved settings and declared node fields when copying", async () => {
    const agents: StudioPresetOptions = { ...options, agents: [options.agents[0]!, {
      nodeId: "draft", agentId: "draft-agent", model: "draft-source", instructions: "Draft source instructions", tools: ["search"], inline: false
    }], nodes: [...options.nodes, { nodeId: "draft", schema: { type: "object", properties: { format: { type: "string" } } } }] };
    const original = sourceTemplate.versions[0]!;
    const config = { context: original.config.context!, metadata: original.config.metadata!, nodes: {
      support: { model: "support-saved", instructions: "Support saved instructions", tools: ["lookup"], temperature: 0.4, tone: "warm" },
      draft: { model: "draft-saved", instructions: "", tools: [], temperature: 0, format: "short" },
      route: { enabled: false }
    } };
    const { host, api, entryId, unchanged } = await mount(info.capabilities, agents, {
      ...sourceTemplate, versions: [{ ...original, config }, sourceTemplate.versions[1]!]
    });
    duplicate(host, 1);
    expect(controls(host.tree, "preset-model").map((field) => field.props.value)).toEqual(["support-saved", "draft-saved"]);
    expect(controls(host.tree, "preset-instructions").map((field) => field.props.value)).toEqual(["Support saved instructions", ""]);
    submit(host); await host.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith(entryId, { name: "Support copy", config });
    unchanged();
  });

  it("keeps an explicit empty instruction override while editing another field", async () => {
    const original = sourceTemplate.versions[0]!;
    const config = { ...original.config, instructions: "" };
    const { host, api, entryId, unchanged } = await mount(info.capabilities, options, {
      ...sourceTemplate, versions: [{ ...original, config }, sourceTemplate.versions[1]!]
    });
    duplicate(host, 1);
    expect(one(host, "preset-instructions").props.value).toBe("");
    change(host, "preset-model", "changed-model");
    submit(host); await host.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith(entryId, { name: "Support copy", config: { ...config, model: "changed-model" } });
    unchanged();
  });

  it("shows and edits a single agent's saved node overrides without adding ineffective top-level settings", async () => {
    const original = sourceTemplate.versions[0]!;
    const config = { nodes: { support: { model: "node-model", instructions: "", tools: ["lookup"], temperature: 0.4 } } };
    const { host, api, entryId, unchanged } = await mount(info.capabilities, options, {
      ...sourceTemplate, versions: [{ ...original, config }, sourceTemplate.versions[1]!]
    });
    duplicate(host, 1);
    expect(one(host, "preset-model").props.value).toBe("node-model");
    expect(one(host, "preset-instructions").props.value).toBe("");
    change(host, "preset-model", "changed-node-model");
    submit(host); await host.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith(entryId, { name: "Support copy", config: {
      nodes: { support: { ...config.nodes.support, model: "changed-node-model" } }
    } });
    unchanged();
  });

  it.each<{ shape: string; config: StudioPresetConfig }>([
    { shape: "an empty saved agent node", config: { nodes: { support: {} } } },
    { shape: "an empty saved nodes map", config: { nodes: {} } }
  ])("preserves $shape exactly when duplicating with two changeable agents", async ({ config }) => {
    const agents: StudioPresetOptions = { ...options, agents: [options.agents[0]!, {
      nodeId: "draft", agentId: "draft-agent", model: "draft-source", instructions: "Draft source instructions", tools: ["search"], inline: false
    }] };
    const original = sourceTemplate.versions[0]!;
    const { host, api, entryId, unchanged } = await mount(info.capabilities, agents, {
      ...sourceTemplate, versions: [{ ...original, config }, sourceTemplate.versions[1]!]
    });
    duplicate(host, 1);
    expect(controls(host.tree, "preset-model").map((field) => field.props.value)).toEqual(["", ""]);
    expect(controls(host.tree, "preset-instructions").map((field) => field.props.value)).toEqual(["", ""]);
    submit(host); await host.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith(entryId, { name: "Support copy", config });
    expect(api.createPreset.mock.calls[0]?.[1].config).toStrictEqual(config);
    unchanged();
  });

  it.each([{}, { instructions: "" }])("preserves a __proto__ node containing %j as an own saved record", async (node) => {
    const config: StudioPresetConfig = { nodes: { ["__proto__"]: node } };
    const agents: StudioPresetOptions = { ...options, agents: [
      { ...options.agents[0]!, nodeId: "__proto__" },
      { ...options.agents[0]!, nodeId: "draft", agentId: "draft-agent" }
    ] };
    const { host, api, entryId, unchanged } = await mount(info.capabilities, agents, {
      ...sourceTemplate, versions: [{ ...sourceTemplate.versions[0]!, config }, sourceTemplate.versions[1]!]
    });
    duplicate(host, 1);
    submit(host); await host.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith(entryId, { name: "Support copy", config });
    expect(api.createPreset.mock.calls[0]?.[1].config).toStrictEqual(config);
    unchanged();
  });

  describe("a single agent with a saved top-level model and node instructions", () => {
    const config: StudioPresetConfig = { model: "saved-model", nodes: { support: { instructions: "Saved instructions" } } };
    const template: StudioPreset = {
      ...sourceTemplate, versions: [{ ...sourceTemplate.versions[0]!, config }, sourceTemplate.versions[1]!]
    };

    it("shows both saved values in the duplicate form", async () => {
      const { host, api, unchanged } = await mount(info.capabilities, options, template);
      duplicate(host, 1);
      expect(one(host, "preset-model").props.value).toBe("saved-model");
      expect(one(host, "preset-instructions").props.value).toBe("Saved instructions");
      expect(api.createPreset).not.toHaveBeenCalled();
      unchanged();
    });

    it("saves an untouched duplicate with the exact original configuration", async () => {
      const { host, api, entryId, unchanged } = await mount(info.capabilities, options, template);
      duplicate(host, 1);
      submit(host); await host.settle();
      expect(api.createPreset).toHaveBeenCalledExactlyOnceWith(entryId, { name: "Support copy", config });
      expect(api.createPreset.mock.calls[0]?.[1].config).toStrictEqual(config);
      unchanged();
    });

    it("removes the top-level model when its field is cleared while preserving node instructions", async () => {
      const { host, api, entryId, unchanged } = await mount(info.capabilities, options, template);
      duplicate(host, 1);
      change(host, "preset-model", "");
      submit(host); await host.settle();
      const expectedConfig: StudioPresetConfig = { nodes: { support: { instructions: "Saved instructions" } } };
      expect(api.createPreset).toHaveBeenCalledExactlyOnceWith(entryId, { name: "Support copy", config: expectedConfig });
      expect(api.createPreset.mock.calls[0]?.[1].config).toStrictEqual(expectedConfig);
      unchanged();
    });
  });

  it("keeps an edited copy draft across a disconnected connection", async () => {
    const { host, connection, api, entryId, source, unchanged } = await mount();
    duplicate(host, 1);
    change(host, "preset-name", "My edited copy");
    change(host, "preset-model", "edited-model");
    api.info.mockRejectedValue(new TypeError("Server unavailable"));
    await connection.probe(); await host.settle();
    expect(connection.gate.kind).toBe("unreachable");
    expect(buttons(host.tree, "Duplicate")).toHaveLength(0);
    expect(api.createPreset).not.toHaveBeenCalled();
    api.info.mockResolvedValue(info);
    await connection.probe(); await host.settle();
    expect(one(host, "preset-name").props.value).toBe("My edited copy");
    expect(one(host, "preset-model").props.value).toBe("edited-model");
    submit(host); await host.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith(entryId, { name: "My edited copy", config: {
      ...source.versions[0]!.config, model: "edited-model"
    } });
    unchanged();
  });

  it("does not offer Duplicate on a connected page without the presets capability", async () => {
    const { host, api, activeUnchanged } = await mount(["source-edit"]);
    expect(buttons(host.tree, "Duplicate")).toHaveLength(0);
    expect(controls(host.tree, "preset-editor")).toHaveLength(0);
    expect(api.createPreset).not.toHaveBeenCalled();
    activeUnchanged();
  });

  it("offers no Duplicate or preset editing entry on a read-only page", async () => {
    const { host, connection, entryId, api, unchanged } = await mount();
    host.unmount();
    const page = new ActionHost(() => <ConnectionProvider connection={connection}>
      <PresetPicker entryId={entryId} readOnly />
    </ConnectionProvider>);
    hosts.push(page); await page.settle();
    expect(controls(page.tree, "presets-open")).toHaveLength(0);
    expect(buttons(page.tree, "Duplicate")).toHaveLength(0);
    expect(api.createPreset).not.toHaveBeenCalled();
    unchanged();
  });

  it("removes Duplicate when the connection stops answering while retaining saved versions", async () => {
    const { host, connection, api, activeUnchanged } = await mount();
    expect(buttons(host.tree, "Duplicate")).toHaveLength(2);
    api.info.mockRejectedValue(new TypeError("Server unavailable"));
    await connection.probe(); await host.settle();
    expect(connection.gate.kind).toBe("unreachable");
    expect(buttons(host.tree, "Duplicate")).toHaveLength(0);
    expect(controls(host.tree, "preset-version")).toHaveLength(2);
    expect(controls(host.tree, "preset-editor")).toHaveLength(0);
    expect(api.createPreset).not.toHaveBeenCalled();
    activeUnchanged();
  });
});
