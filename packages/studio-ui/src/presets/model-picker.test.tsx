import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioInfo, StudioPresetCatalog, StudioPresetOptions, StudioThread } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change, click, controls } from "./actions.test-helpers.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "p", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
};
const agent = (agentId: string, inline = false) => ({ nodeId: agentId, agentId, model: "source-model", instructions: "x", tools: [], inline });
const options = (...agents: ReturnType<typeof agent>[]): StudioPresetOptions => ({ agents, contextSchema: null, nodes: [], problems: [] });
const hosts: ActionHost[] = [];
let sequence = 0;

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

async function mount(agents: ReturnType<typeof agent>[], models: "ok" | "fail") {
  const { ModelPicker } = await import("./ModelPicker.js") as { ModelPicker: (props: { entryId: string; threadId?: string }) => ReactElement | null };
  const entryId = `model-entry-${++sequence}`;
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  const catalog: StudioPresetCatalog = { protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: [], options: options(...agents) };
  vi.spyOn(connection.api, "presets").mockResolvedValue(catalog);
  const paths: string[] = [];
  vi.spyOn(connection.api, "send").mockImplementation((async (_method: string, path: string) => {
    paths.push(path);
    if (models === "fail") throw new Error("models refused");
    return { models: [
      { id: "local:a", provider: "local", displayName: "Model A", available: true },
      { id: "local:b", provider: "local", displayName: "Model B", available: false, reason: "no_credentials" }
    ] };
  }) as never);
  let stored: string | null = null;
  vi.spyOn(connection.api, "getThread").mockImplementation(async () => ({ id: "t", entryId, name: "T", metadata: {}, model: stored } as unknown as StudioThread));
  const update = vi.spyOn(connection.api, "updateThread").mockImplementation(async (_id, request) => {
    stored = (request as { model?: string | null }).model ?? null; return { id: "t", model: stored } as unknown as StudioThread;
  });
  const host = new ActionHost(() => <ConnectionProvider connection={connection}><ModelPicker entryId={entryId} threadId="t" /></ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  return { host, update, paths, entryId };
}

const text = (node: unknown): string => (typeof node === "string" || typeof node === "number" ? String(node)
  : Array.isArray(node) ? node.map(text).join("") : node !== null && typeof node === "object" && "props" in node ? text((node as { props: { children?: unknown } }).props.children) : "");

describe("the model picker", () => {
  it("model picker offers only available registered models and keeps one for the conversation", async () => {
    const { host, update, paths, entryId } = await mount([agent("support")], "ok");
    expect(paths).toContain(`/studio/v1/models?entryId=${encodeURIComponent(entryId)}`);
    const select = controls(host.tree, "model-picker")[0]!;
    const ids = (Array.isArray(select.props.children) ? select.props.children.flat() : [select.props.children]) as { props: { value?: string; children?: unknown } }[];
    expect(ids.map((option) => option.props.value ?? "")).toEqual(["", "local:a"]);
    expect(text(ids[0])).toContain("Default (source-model)");
    change(host, "model-picker", "local:a"); await host.settle();
    click(host, "keep-model"); await host.settle();
    expect(update).toHaveBeenCalledWith("t", { model: "local:a" });
    // Hidden: two distinct changeable agents, or a failed read.
    const two = await mount([agent("support"), agent("billing")], "ok");
    expect(controls(two.host.tree, "model-picker")).toHaveLength(0);
    const failed = await mount([agent("support")], "fail");
    expect(controls(failed.host.tree, "model-picker")).toHaveLength(0);
  });
});
