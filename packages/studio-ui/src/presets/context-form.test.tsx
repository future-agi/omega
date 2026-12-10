import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioClient, StudioPreset, StudioPresetOptions } from "@omega/studio-protocol/client";
import { ActionHost, change, click, controls } from "./actions.test-helpers.js";
import { PresetEditor } from "./PresetEditor.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./AgentFields.js", () => ({ AgentFields: () => null }));
const api = vi.hoisted(() => ({
  createPreset: vi.fn<StudioClient["createPreset"]>(),
  createPresetVersion: vi.fn<StudioClient["createPresetVersion"]>()
}));
vi.mock("./usePresets.js", () => ({
  usePresets: () => ({ write: <T,>(call: (client: typeof api) => Promise<T>) => call(api) })
}));

const schema: NonNullable<StudioPresetOptions["contextSchema"]> = {
  type: "object", required: ["customer", "tier"],
  properties: {
    customer: { type: "string", title: "Customer", description: "The customer to help." },
    budget: { type: "number", title: "Budget" },
    attempts: { type: "integer", title: "Attempts" },
    enabled: { type: "boolean", title: "Enabled" },
    tier: { type: "string", title: "Tier", enum: ["basic", "pro"] }
  }
};
const context = { customer: "Acme", budget: 1.5, attempts: 2, enabled: false, tier: "pro" };
const preset: StudioPreset = {
  id: "setting-1", entryId: "entry", name: "Support", description: null, incarnation: "setting-1-incarnation", activeVersion: 1, latestVersion: 1,
  default: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  versions: [{ version: 1, config: { context, metadata: { owner: "support" }, nodes: { agent: { tone: "warm" } } }, createdAt: "2026-01-01T00:00:00Z", note: null, name: "Support", description: null, entryId: "entry" }]
};

type NodeProps = {
  children?: ReactNode; "data-field"?: string; "data-mode"?: string; htmlFor?: string; inputMode?: string;
  type?: string; value?: unknown; checked?: boolean; "aria-describedby"?: string;
  onChange?: (event: { target: { value: string; checked: boolean } }) => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
};
let host: ActionHost | undefined;
function nodes(node: ReactNode): ReactElement<NodeProps>[] {
  return Children.toArray(node).flatMap((child) => isValidElement<NodeProps>(child) ? [child, ...nodes(child.props.children)] : []);
}
function one(id: string) { return controls(host!.tree, id)[0] as ReactElement<NodeProps> | undefined; }
function field(path: string) { return nodes(host!.tree).find((node) => node.props["data-field"] === `/preset-context${path}`)!; }
function edit(path: string, value: string, checked = false) {
  field(path).props.onChange!({ target: { value, checked } }); host!.render();
}
function submit() { one("preset-editor")!.props.onSubmit!({ preventDefault: vi.fn() }); host!.render(); }
function open(contextSchema: StudioPresetOptions["contextSchema"] = schema, existing?: StudioPreset) {
  const options: StudioPresetOptions = { agents: [], nodes: [], problems: [], contextSchema };
  host = new ActionHost(() => <PresetEditor entryId="entry" options={options} {...(existing === undefined ? {} : { preset: existing })} done={() => undefined} />);
  if (existing === undefined) change(host, "preset-name", "Support");
}
const mode = () => one("preset-context-editor")?.props["data-mode"];

beforeEach(() => { api.createPreset.mockReset().mockResolvedValue(preset); api.createPresetVersion.mockReset().mockResolvedValue(preset); });
afterEach(() => { host?.unmount(); host = undefined; });

describe("preset context schema form", () => {
  it("starts with typed fields, required markers, enum options and schema descriptions", () => {
    open();
    expect(mode()).toBe("form");
    expect(one("preset-context")).toBeUndefined();
    expect(field("/customer").type).toBe("input");
    expect(field("/budget").props.inputMode).toBe("decimal");
    expect(field("/attempts").props.inputMode).toBe("numeric");
    expect(field("/enabled").props.type).toBe("checkbox");
    expect(field("/tier").type).toBe("select");
    const html = renderToStaticMarkup(host!.tree);
    expect(html).toContain("Customer (required)");
    expect(html).toContain("Tier (required)");
    expect(html).toContain("The customer to help.");
    expect(html).toContain("(optional)");
    expect(html).toContain('value="1">pro</option>');
    expect(field("/customer").props["aria-describedby"]).toBeDefined();
    expect(one("preset-context-mode")!.props.children).toBe("Raw JSON");
  });

  it("saves strings, numbers, integers, booleans and enum values as the same context JSON", async () => {
    open();
    edit("/customer", "Acme"); edit("/budget", "1.5"); edit("/attempts", "2");
    edit("/enabled", "", false); edit("/tier", "1");
    submit(); await host!.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith("entry", { name: "Support", config: { context } });
  });

  it("edits the active version and preserves configuration the context form does not own", async () => {
    open(schema, preset);
    expect(field("/budget").props.value).toBe("1.5");
    expect(field("/enabled").props.checked).toBe(false);
    expect(field("/tier").props.value).toBe("1");
    edit("/budget", "3.25");
    submit(); await host!.settle();
    expect(api.createPresetVersion).toHaveBeenCalledExactlyOnceWith("setting-1", {
      config: { ...preset.versions[0]!.config, context: { ...context, budget: 3.25 } }
    });
  });

  it("round-trips between form and Raw JSON without changing JSON value types", async () => {
    open(schema, preset);
    click(host!, "preset-context-mode");
    expect(mode()).toBe("raw");
    expect(JSON.parse(String(one("preset-context")!.props.value))).toEqual(context);
    const changed = { ...context, tier: "basic", enabled: true, attempts: 4 };
    change(host!, "preset-context", JSON.stringify(changed));
    click(host!, "preset-context-mode");
    expect(mode()).toBe("form");
    expect(field("/tier").props.value).toBe("0");
    expect(field("/enabled").props.checked).toBe(true);
    expect(field("/attempts").props.value).toBe("4");
    submit(); await host!.settle();
    expect(api.createPresetVersion.mock.calls[0]![1].config?.context).toEqual(changed);
  });

  it("falls back to JSON for a complex schema and saves it unchanged", async () => {
    open({ type: "object", properties: { choice: { oneOf: [{ type: "string" }, { type: "number" }] } } });
    expect(mode()).toBe("raw");
    expect(one("preset-context-mode")).toBeUndefined();
    change(host!, "preset-context", '{"choice": 3}');
    submit(); await host!.settle();
    expect(api.createPreset.mock.calls[0]![1].config?.context).toEqual({ choice: 3 });
  });

  it("opens raw for an optional object with required children and saves without that object", async () => {
    open({ type: "object", properties: {
      name: { type: "string" },
      address: { type: "object", required: ["city"], properties: { city: { type: "string" } } }
    } });
    expect(mode()).toBe("raw");
    expect(one("preset-context-mode")).toBeUndefined();
    change(host!, "preset-context", '{"name":"Alice"}');
    submit(); await host!.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith("entry", { name: "Support", config: { context: { name: "Alice" } } });
    expect(one("preset-problem")).toBeUndefined();
  });

  it("opens raw when the schema requires a key it does not declare and saves the context as typed", async () => {
    open({ type: "object", required: ["tenant"], properties: { note: { type: "string" } } });
    expect(mode()).toBe("raw");
    expect(one("preset-context-mode")).toBeUndefined();
    change(host!, "preset-context", '{"note":"hi","tenant":"acme"}');
    submit(); await host!.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith("entry", { name: "Support", config: { context: { note: "hi", tenant: "acme" } } });
  });

  it("opens raw when a nested object or list item requires an undeclared key", () => {
    open({ type: "object", required: ["address"], properties: {
      address: { type: "object", required: ["city"], properties: { street: { type: "string" } } }
    } });
    expect(mode()).toBe("raw");
    host!.unmount(); host = undefined;
    open({ type: "object", properties: {
      lines: { type: "array", items: { type: "object", required: ["sku"], properties: { qty: { type: "integer" } } } }
    } });
    expect(mode()).toBe("raw");
  });

  it("opens raw for an optional list with minItems and saves a context that omits it", async () => {
    open({ type: "object", properties: {
      name: { type: "string" },
      tags: { type: "array", minItems: 1, items: { type: "string" } }
    } });
    expect(mode()).toBe("raw");
    change(host!, "preset-context", '{"name":"Alice"}');
    submit(); await host!.settle();
    expect(api.createPreset).toHaveBeenCalledExactlyOnceWith("entry", { name: "Support", config: { context: { name: "Alice" } } });
    expect(one("preset-problem")).toBeUndefined();
  });

  it("detects optional objects with required descendants below a required parent", async () => {
    open({ type: "object", required: ["profile"], properties: {
      profile: { type: "object", properties: {
        name: { type: "string" },
        address: { type: "object", properties: {
          location: { type: "object", required: ["city"], properties: { city: { type: "string" } } }
        } }
      } }
    } });
    expect(mode()).toBe("raw");
    expect(one("preset-context-mode")).toBeUndefined();
    change(host!, "preset-context", '{"profile":{"name":"Alice"}}');
    submit(); await host!.settle();
    expect(api.createPreset.mock.calls[0]![1].config?.context).toEqual({ profile: { name: "Alice" } });
  });

  it("detects optional objects with required children inside list items", async () => {
    open({ type: "object", properties: {
      contacts: { type: "array", items: { type: "object", properties: {
        name: { type: "string" },
        address: { type: "object", required: ["city"], properties: { city: { type: "string" } } }
      } } }
    } });
    expect(mode()).toBe("raw");
    expect(one("preset-context-mode")).toBeUndefined();
    change(host!, "preset-context", '{"contacts":[{"name":"Alice"}]}');
    submit(); await host!.settle();
    expect(api.createPreset.mock.calls[0]![1].config?.context).toEqual({ contacts: [{ name: "Alice" }] });
  });

  it("keeps required objects and optional objects without required descendants in form mode", async () => {
    open({ type: "object", required: ["profile"], properties: {
      profile: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
      address: { type: "object", properties: { city: { type: "string" } } }
    } });
    expect(mode()).toBe("form");
    edit("/profile/name", "Alice");
    submit(); await host!.settle();
    expect(api.createPreset.mock.calls[0]![1].config?.context).toEqual({ profile: { name: "Alice" } });
  });

  it("keeps extra saved fields in raw mode instead of losing them in the form", async () => {
    const extra = { ...context, other: { keep: [1, 2] } };
    open(schema, { ...preset, versions: [{ ...preset.versions[0]!, config: { context: extra } }] });
    expect(mode()).toBe("raw");
    click(host!, "preset-context-mode");
    expect(mode()).toBe("raw");
    expect(JSON.parse(String(one("preset-context")!.props.value))).toEqual(extra);
    expect(renderToStaticMarkup(host!.tree)).toContain("keep editing it as JSON");
    submit(); await host!.settle();
    expect(api.createPresetVersion.mock.calls[0]![1].config?.context).toEqual(extra);
  });

  it("keeps malformed raw text and uses the existing save error", () => {
    open(); click(host!, "preset-context-mode");
    change(host!, "preset-context", '{"customer":');
    click(host!, "preset-context-mode");
    expect(mode()).toBe("raw");
    expect(one("preset-context")!.props.value).toBe('{"customer":');
    submit();
    expect(api.createPreset).not.toHaveBeenCalled();
    expect(one("preset-problem")!.props.children).toBe("Context is not JSON.");
  });

  it("does not save or discard an invalid form number when Raw JSON is requested", async () => {
    open(schema, preset);
    edit("/attempts", "2.5");
    submit();
    expect(api.createPresetVersion).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(host!.tree)).toContain("must be a whole number");
    click(host!, "preset-context-mode");
    expect(mode()).toBe("form");
    expect(field("/attempts").props.value).toBe("2.5");
    edit("/attempts", "3");
    click(host!, "preset-context-mode");
    expect(mode()).toBe("raw");
    submit(); await host!.settle();
    expect(api.createPresetVersion.mock.calls[0]![1].config?.context).toEqual({ ...context, attempts: 3 });
  });

  it("reports missing required fields after editing and saves once the enum is chosen", async () => {
    open(); edit("/customer", "Acme"); submit();
    expect(api.createPreset).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(host!.tree)).toContain("Choose Tier");
    edit("/tier", "0"); submit(); await host!.settle();
    expect(api.createPreset.mock.calls[0]![1].config?.context).toEqual({ customer: "Acme", tier: "basic" });
  });

  it("leaves an untouched context absent, including defaults, exactly as the empty JSON box did", async () => {
    open({ type: "object", properties: { count: { type: "integer", default: 5 } } });
    expect(mode()).toBe("form");
    submit(); await host!.settle();
    expect(api.createPreset.mock.calls[0]![1].config).toEqual({});
  });

  it("clearing raw context removes it and toggling to the form does not reintroduce it", async () => {
    // No required names here: a save that leaves a required value empty is refused (pq-r7-run-settings-phone.test.tsx).
    open({ ...schema, required: [] }, preset); click(host!, "preset-context-mode");
    change(host!, "preset-context", ""); click(host!, "preset-context-mode");
    expect(mode()).toBe("form");
    submit(); await host!.settle();
    expect(api.createPresetVersion.mock.calls[0]![1].config?.context).toBeUndefined();
  });

  it("does not add context controls when the entry has no context schema", () => {
    open(null);
    expect(one("preset-context-editor")).toBeUndefined();
    expect(one("preset-context")).toBeUndefined();
  });
});
