// The graph names the assistant: the entry's single changeable agent node carries one quiet line, "Assistant: <name>", that
// follows the chosen assistant; no other node carries it. The line sits inside the card, one line, cut with an ellipsis.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioPreset, StudioPresetAgentOption, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";
import { gnode } from "./map-test-runs.js";
import { NodeAssistant } from "./NodeAssistant.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "assistants", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const agent = (nodeId: string, agentId: string, inline = false): StudioPresetAgentOption => ({ nodeId, agentId, model: "m", instructions: "x", tools: [], inline });
const preset = (entryId: string, id: string, name: string): StudioPreset => ({
  id, entryId, name, description: null, incarnation: `${id}-i`, activeVersion: 2, latestVersion: 2, default: false,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", versions: []
});
const hosts: ActionHost[] = [];
let sequence = 0;

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); } }
  });
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => { for (const host of hosts.splice(0)) host.unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function mount(agents: StudioPresetAgentOption[], nodeId: string, choose: string | undefined) {
  const entryId = `graph-${++sequence}`;
  if (choose !== undefined) window.localStorage.setItem(`omega-studio-preset:${entryId}`, choose);
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: [preset(entryId, "ada", "Ada")],
    options: { agents, contextSchema: null, bridgeConfigurable: false, nodes: [], problems: [] }
  };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockResolvedValue(catalog);
  const host = new ActionHost(() => (
    <ConnectionProvider connection={connection}>
      <NodeAssistant entryId={entryId} node={gnode(nodeId, "agent")} />
    </ConnectionProvider>
  ));
  hosts.push(host);
  await host.settle();
  return { host, entryId };
}
const text = (node: ReactNode): string => Array.isArray(node) ? node.map(text).join("") : typeof node === "string" || typeof node === "number" ? String(node) : "";
const line = (host: ActionHost) => controls(host.tree, "node-assistant")[0] as ReactElement<{ title?: string; children?: ReactNode }> | undefined;

describe("the assistant on the graph's agent node", () => {
  it("names the graph's own assistant on the one changeable agent node", async () => {
    const { host, entryId } = await mount([agent("draft", "a")], "draft", undefined);
    expect(text(line(host)?.props.children)).toBe(`Agent: ${entryId}'s own agent`);
    expect(line(host)?.props.title).toBe(`Agent: ${entryId}'s own agent`);
  });

  it("follows the chosen assistant, with its version", async () => {
    const { host } = await mount([agent("draft", "a")], "draft", "ada");
    expect(text(line(host)?.props.children)).toBe("Agent: Ada (v2)");
  });

  it("is left off a node that is not the entry's single changeable agent", async () => {
    expect(line((await mount([agent("draft", "a"), agent("check", "b")], "draft", undefined)).host)).toBeUndefined();
    expect(line((await mount([agent("draft", "a")], "other", undefined)).host)).toBeUndefined();
    expect(line((await mount([agent("draft", "a", true)], "draft", undefined)).host)).toBeUndefined();
  });

  it("draws nothing where no connection is mounted", () => {
    const host = new ActionHost(() => <NodeAssistant entryId="solo" node={gnode("draft", "agent")} />);
    hosts.push(host);
    expect(line(host)).toBeUndefined();
  });

  it("is one line inside the card, cut with an ellipsis", () => {
    const css = readFileSync(fileURLToPath(new URL("./map.css", import.meta.url)), "utf8");
    const rule = css.match(/\.map-assistant\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toMatch(/white-space:\s*nowrap/);
    expect(rule).toMatch(/text-overflow:\s*ellipsis/);
    expect(rule).toMatch(/overflow:\s*hidden/);
  });
});
