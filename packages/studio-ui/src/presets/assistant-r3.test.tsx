// The assistant picker, third iteration: the Graph view names the assistant the way the chat view does (no "settings"
// for an assistant), "New assistant" is offered from whichever row is selected and warns in place about a repeated name,
// and the graph's own row says in words which assistant the new runs use.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioPreset, StudioPresetCatalog, StudioPresetOptions } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change, click, controls } from "./actions.test-helpers.js";
import { PresetSheet } from "./PresetSheet.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "assistants", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const agent = { nodeId: "agent", agentId: "agent", model: "source-model", instructions: "x", tools: [], inline: false };
const options: StudioPresetOptions = { agents: [agent], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] };
const hosts: ActionHost[] = [];
let sequence = 0;

const preset = (entryId: string, id: string, name: string, isDefault: boolean): StudioPreset => ({
  id, entryId, name, description: null, incarnation: `${id}-incarnation`, activeVersion: 1, latestVersion: 1, default: isDefault,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  versions: [{ version: 1, config: { instructions: "Be brief." }, createdAt: "2026-01-01T00:00:00Z", note: null, name, description: null, entryId }]
});

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); } }
  });
  vi.stubGlobal("document", { activeElement: null });
  vi.stubGlobal("fetch", vi.fn(async (): Promise<Response> => { throw new Error("Unexpected network request"); }));
});
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function mount(view: (entryId: string) => ReactElement, defaultId: string | null = null) {
  const entryId = `graph-${++sequence}`;
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: defaultId, options,
    presets: [preset(entryId, "ada", "Ada", defaultId === "ada"), preset(entryId, "bo", "Bo", defaultId === "bo")]
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  vi.spyOn(connection.api, "send").mockImplementation((async () => ({ models: [] })) as never);
  const host = new ActionHost(() => <ConnectionProvider connection={connection}>{view(entryId)}</ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  return { host, entryId };
}

const text = (node: unknown): string => (typeof node === "string" || typeof node === "number" ? String(node)
  : Array.isArray(node) ? node.map(text).join("") : node !== null && typeof node === "object" && "props" in node ? text((node as { props: { children?: unknown } }).props.children) : "");
const flat = (node: ReactNode): string => text(node);
const source = (file: string) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");

describe("finding 1: the Graph view names the assistant like the chat view", () => {
  it("the Graph view keeps its composer footer within the calm budget: the assistant is chosen in the sheet, and the agent node and the run note say which one the next run uses", () => {
    expect(source("../app/EntryView.tsx")).not.toContain("ComposerAssistant");
    expect(source("../app/EntryView.tsx")).toContain("Next run uses ");
    expect(source("../graph/NodeCard.tsx")).toContain("NodeAssistant");
  });

  it("no assistant is called a setting where a person reads", () => {
    expect(source("../app/workspace-actions.tsx")).toContain('label: "Agents…"');
    expect(source("../app/workspace-actions.tsx")).not.toContain('"Change settings…"');
    expect(source("../try-call/useTrySettings.ts")).not.toMatch(/run with the setting|goes back to As written/);
  });
});
