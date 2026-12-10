import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioEntry, StudioInfo, StudioPreset, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change, click, controls, type ControlProps } from "./actions.test-helpers.js";
import { PresetSheet } from "./PresetSheet.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"],
  server: { name: "omega dev", version: "test" },
  project: { name: "preset-project", source: "manifest", entries: 2, loadErrors: 0 },
  capabilities: ["presets", "source-edit"],
  store: { kind: "memory", location: null, deletesRuns: true },
  tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};

type Props = ControlProps & { href?: string; "data-preset-id"?: string; "aria-pressed"?: boolean; onSubmit?: (event: { preventDefault: () => void }) => void };
function text(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  return isValidElement<Props>(node) ? text(node.props.children) : "";
}
function rows(host: ActionHost): ReactElement<Props>[] { return controls(host.tree, "preset-search-row") as ReactElement<Props>[]; }
function rowOf(host: ActionHost, presetId: string): ReactElement<Props> {
  const found = rows(host).filter((row) => row.props["data-preset-id"] === presetId);
  expect(found, `one row for ${presetId}`).toHaveLength(1);
  return found[0]!;
}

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

function preset(id: string, entryId: string, name: string): StudioPreset {
  return {
    id, entryId, name, description: null, incarnation: `${id}-incarnation`, activeVersion: 1, latestVersion: 1, default: false,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z",
    versions: [{ version: 1, createdAt: "2026-01-01T00:00:00Z", note: null, name, description: null, entryId, config: { metadata: { purpose: "support" } } }]
  };
}

async function mount() {
  const entryId = `search-entry-${++sequence}`;
  const here = preset("here-1", entryId, "Support fast");
  const there = preset("there-1", "other-entry", "Support careful");
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: [here],
    options: { agents: [], contextSchema: { type: "object" }, nodes: [], problems: [] }
  };
  const labels = [
    { id: entryId, label: "Support agent" }, { id: "other-entry", label: "Billing graph" }
  ] as unknown as StudioEntry[];
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  const api = {
    info: vi.spyOn(connection.api, "info").mockResolvedValue(info),
    presets: vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog),
    searchPresets: vi.spyOn(connection.api, "searchPresets").mockResolvedValue({ presets: [here, there], total: 2 }),
    countPresets: vi.spyOn(connection.api, "countPresets").mockResolvedValue({ count: 30 }),
    entries: vi.spyOn(connection.api, "entries").mockResolvedValue({ entries: labels } as Awaited<ReturnType<typeof connection.api.entries>>)
  };
  const close = vi.fn();
  const host = new ActionHost(() => <ConnectionProvider connection={connection}>
    <PresetSheet entryId={entryId} close={close} />
  </ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  expect(connection.gate.kind).toBe("ready");
  return { host, api, close, entryId, here, there };
}

async function submit(host: ActionHost) {
  const form = controls(host.tree, "preset-search")[0] as ReactElement<Props> | undefined;
  expect(form?.props.onSubmit).toBeTypeOf("function");
  form!.props.onSubmit!({ preventDefault: vi.fn() });
  host.render();
  await host.settle();
}

describe("find settings in every agent", () => {
  it("searches settings of every agent by name only when asked, and says how many match", async () => {
    const { host, api } = await mount();
    expect(api.searchPresets).not.toHaveBeenCalled();
    expect(api.countPresets).not.toHaveBeenCalled();
    expect(api.entries).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    change(host, "preset-search-name", "supp");
    await submit(host);
    expect(api.searchPresets).toHaveBeenCalledExactlyOnceWith({ name: "supp", sortBy: "updatedAt", sortOrder: "desc", limit: 20, offset: 0 });
    expect(api.countPresets).toHaveBeenCalledWith({});
    expect(rows(host)).toHaveLength(2);
    expect(text(controls(host.tree, "preset-search-count")[0]?.props.children)).toBe("2 of 30 agents match.");
  });

  it("filters by a text tag and sorts by name", async () => {
    const { host, api } = await mount();
    change(host, "preset-search-tag", "purpose");
    change(host, "preset-search-value", "support");
    change(host, "preset-search-sort", "name");
    await submit(host);
    const call = api.searchPresets.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(call).toEqual({ metadata: { purpose: "support" }, sortBy: "name", sortOrder: "asc", limit: 20, offset: 0 });
    expect(Object.hasOwn(call, "name")).toBe(false);
  });

  it("uses a match of this agent and links a match of another agent to that agent", async () => {
    const { host, close } = await mount();
    await submit(host);
    const here = rowOf(host, "here-1");
    click(host, "preset-search-use");
    expect(text(here.props.children)).toContain("Support fast");
    const chosen = controls(host.tree, "preset-row").find((row) => (row as ReactElement<Props>).props["data-preset-id"] === "here-1") as ReactElement<Props>;
    expect(chosen.props["aria-pressed"]).toBe(true);
    const there = rowOf(host, "there-1");
    const open = controls(there, "preset-search-open")[0] as ReactElement<Props>;
    expect(open.props.href).toBe("#/e/other-entry");
    expect(text(open.props.children)).toContain("Billing graph");
    open.props.onClick!();
    expect(close).toHaveBeenCalled();
  });

  it("pages only when more match and shows a failed search in words", async () => {
    const { host, api, here } = await mount();
    api.searchPresets.mockResolvedValue({ presets: [here], total: 25 });
    await submit(host);
    expect(controls(host.tree, "preset-search-next")).toHaveLength(1);
    expect(controls(host.tree, "preset-search-prev")).toHaveLength(0);
    click(host, "preset-search-next");
    await host.settle();
    expect(api.searchPresets.mock.calls.at(-1)![0]).toEqual({ sortBy: "updatedAt", sortOrder: "desc", limit: 20, offset: 20 });
    api.searchPresets.mockRejectedValue(new Error("Search failed: try again"));
    await submit(host);
    expect(text(controls(host.tree, "preset-search-problem")[0]?.props.children)).toBe("Search failed: try again");
    expect(rows(host)).toHaveLength(0);
  });
});
