// The assistant picker, second iteration: which assistant a run ran with, a model picker that agrees with the
// assistant, one noun ("assistant"), a confirmation after Make default, the words for what a person can do on the graph's
// own assistant, a failed run's cause in plain words, and no "409 implicit" wording.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StudioClientError, type StudioChatAgentMessage, type StudioInfo, type StudioPreset, type StudioPresetCatalog, type StudioPresetOptions, type StudioRunView
} from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { Transcript } from "../chat/Transcript.js";
import { RunLineView } from "../story/RunLineView.js";
import { ActionHost, change, click, controls } from "./actions.test-helpers.js";
import { deleteProblem } from "./assistant-words.js";
import { PresetPicker } from "./PresetPicker.js";
import { PresetSheet } from "./PresetSheet.js";
import { usePresets } from "./usePresets.js";

// The test host expands components itself and cannot suspend: stand the lazy wrapper in with the real sheet.
vi.mock("./LazyPresetSheet.js", async () => ({ LazyPresetSheet: (await import("./PresetSheet.js")).PresetSheet }));

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
// The sheet is drawn on the page body in a browser; here it stays in the tree the test reads.
vi.mock("react-dom", async (original) => ({ ...(await original<typeof import("react-dom")>()), createPortal: (child: unknown) => child }));

const info: StudioInfo = {
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
  project: { name: "assistants", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }
};
const agent = { nodeId: "agent", agentId: "agent", model: "source-model", instructions: "x", tools: [], inline: false };
const options: StudioPresetOptions = { agents: [agent], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] };
const hosts: ActionHost[] = [];
let sequence = 0;

function preset(entryId: string, id: string, name: string, isDefault: boolean, model?: string): StudioPreset {
  return {
    id, entryId, name, description: null, incarnation: `${id}-incarnation`, activeVersion: 1, latestVersion: 1, default: isDefault,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    versions: [{ version: 1, config: model === undefined ? { instructions: "Be brief." } : { model }, createdAt: "2026-01-01T00:00:00Z", note: null, name, description: null, entryId }]
  };
}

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

async function mount(view: (entryId: string) => ReactElement, defaultId: string | null = null, models: Record<string, string | undefined> = {}, runView?: unknown) {
  const entryId = `graph-${++sequence}`;
  const ada = preset(entryId, "ada", "Ada", defaultId === "ada", models["ada"]);
  const bo = preset(entryId, "bo", "Bo", defaultId === "bo", models["bo"]);
  let catalog: StudioPresetCatalog = { protocol: "studio-presets/1", entryId, defaultPresetId: defaultId, presets: [ada, bo], options };
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(info);
  vi.spyOn(connection.api, "presets").mockImplementation(async () => catalog);
  vi.spyOn(connection.api, "setDefaultPreset").mockImplementation(async (...[id, presetId]: Parameters<typeof connection.api.setDefaultPreset>) => {
    catalog = { ...catalog, defaultPresetId: presetId, presets: catalog.presets.map((item) => ({ ...item, default: item.id === presetId })) };
    return { entryId: id, presetId, version: presetId === null ? null : 1 };
  });
  vi.spyOn(connection.api, "send").mockImplementation((async () => ({ models: [
    { id: "local:a", provider: "local", displayName: "Model A", available: true },
    { id: "local:b", provider: "local", displayName: "Model B", available: true }
  ] })) as never);
  const run = vi.spyOn(connection.api, "getRun");
  if (runView !== undefined) run.mockResolvedValue(runView as StudioRunView);
  const host = new ActionHost(() => <ConnectionProvider connection={connection}>{view(entryId)}</ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  return { host, entryId, run, connection };
}

const text = (node: unknown): string => (typeof node === "string" || typeof node === "number" ? String(node)
  : Array.isArray(node) ? node.map(text).join("") : node !== null && typeof node === "object" && "props" in node ? text((node as { props: { children?: unknown } }).props.children) : "");
const flat = (node: ReactNode): string => text(node);
const ids = (node: unknown, found: string[] = []): string[] => {
  if (Array.isArray(node)) { node.forEach((child) => ids(child, found)); return found; }
  if (node !== null && typeof node === "object" && "props" in node) {
    const props = (node as { props: { children?: unknown; "data-testid"?: string } }).props;
    if (props["data-testid"] !== undefined) found.push(props["data-testid"]);
    ids(props.children, found);
  }
  return found;
};

const agentMessage = (extra: Partial<StudioChatAgentMessage>): StudioChatAgentMessage => ({
  role: "agent", turn: "t1", runId: "r1", status: "succeeded", text: "hello", error: null, toolCalls: [], ...extra
});
const transcript = (message: StudioChatAgentMessage) => renderToStaticMarkup(
  <Transcript entryId="support" messages={[message]} navigation={[]} title="Support" loading={false} showTools={false} actions={false}
    onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} />
);

describe("finding 1: the run says which assistant it ran with", () => {
  it("the caption under a reply reads Ran with <assistant> (v<n>) and the graph's own assistant is named too", () => {
    expect(transcript(agentMessage({ preset: { id: "ada", name: "Ada", version: 1 } }))).toContain("Ran with Ada (v1)");
    expect(transcript(agentMessage({}))).toMatch(/Ran with [^<]*own agent/);
  });

  it("the story run line says Ran with <assistant> (v<n>), not setting", () => {
    const line = { status: "succeeded", word: "Done", parts: [] } as never;
    const html = renderToStaticMarkup(<RunLineView line={line} selected={false} setting="Ada (v2)" />);
    expect(html).toContain("Ran with Ada (v2)");
    expect(html).not.toContain("setting:");
  });
});

describe("finding 2: the model picker agrees with the chosen assistant", () => {
  it("shows the assistant's model, disabled, with who set it, and never Default (…)", async () => {
    const { ModelPicker } = await import("./ModelPicker.js");
    const { host } = await mount((entryId) => <ModelPicker entryId={entryId} />, "ada", { ada: "local:a" });
    const select = controls(host.tree, "model-picker")[0]!;
    expect(select.props.disabled).toBe(true);
    expect(flat(select.props.children)).toContain("Model A");
    expect(flat(select.props.children)).not.toContain("Default (");
    expect(flat(controls(host.tree, "model-set-by")[0]?.props.children)).toBe("set by Ada");
  });

  it("an assistant that sets no model leaves the model choice open", async () => {
    const { ModelPicker } = await import("./ModelPicker.js");
    const { host } = await mount((entryId) => <ModelPicker entryId={entryId} />, "ada", {});
    expect(controls(host.tree, "model-picker")[0]?.props.disabled).not.toBe(true);
    expect(controls(host.tree, "model-set-by")).toHaveLength(0);
  });
});

describe("finding 4: one noun, assistant", () => {
  it("the graph's own assistant has one stable label, with the default tag when it is the default", async () => {
    const { host, entryId } = await mount((id) => <PresetPicker entryId={id} />);
    const labels = () => controls(host.tree, "preset-option").map((option) => flat(option.props.children));
    expect(labels()).toEqual([`${entryId}'s own agent · default`, "Ada · v1", "Bo · v1"]);
    change(host, "preset-picker", "bo"); await host.settle();
    click(host, "preset-make-default"); await host.settle();
    expect(labels()).toEqual([`${entryId}'s own agent`, "Ada · v1", "Bo · v1 · default"]);
  });

  it("the picker and the sheet never say preset or setting for an assistant", async () => {
    const { host, entryId } = await mount((id) => <><PresetPicker entryId={id} /></>);
    click(host, "presets-open"); await host.settle();
    const words = flat(host.tree);
    expect(words).toContain("Agents");
    expect(words).toContain(`${entryId}'s own agent`);
    expect(words).toContain("New agent");
    expect(words.replace(/preset-/g, "")).not.toMatch(/preset|setting/i);
  });

  it("the sheet shows the chosen assistant's detail and its actions above the search form", async () => {
    const { host } = await mount((id) => <PresetSheet entryId={id} close={() => undefined} />);
    click(host, "preset-row", 1); await host.settle();
    const order = ids(host.tree);
    expect(order.indexOf("preset-default")).toBeGreaterThan(-1);
    expect(order.indexOf("preset-default")).toBeLessThan(order.indexOf("preset-search"));
  });
});

describe("finding 5: Make default says what happened", () => {
  it("confirms in words that new runs use the assistant", async () => {
    const { host } = await mount((id) => <PresetPicker entryId={id} />);
    change(host, "preset-picker", "ada"); await host.settle();
    click(host, "preset-make-default"); await host.settle();
    expect(flat(controls(host.tree, "preset-default-done")[0]?.props.children)).toBe("Default agent set to Ada. New runs use it.");
  });

  it("confirms the switch back to the graph's own assistant", async () => {
    const { host, entryId } = await mount((id) => <PresetPicker entryId={id} />, "ada");
    change(host, "preset-picker", ""); await host.settle();
    click(host, "preset-make-default"); await host.settle();
    expect(flat(controls(host.tree, "preset-default-done")[0]?.props.children)).toBe(`Default agent set to ${entryId}'s own agent. New runs use it.`);
  });
});

describe("finding 6: what a person can do on the graph's own assistant, and what a delete changes", () => {
  it("the graph's own assistant says make another assistant the default instead", async () => {
    const { host } = await mount((id) => <PresetSheet entryId={id} close={() => undefined} />);
    expect(flat(controls(host.tree, "preset-implicit-note")[0]?.props.children)).toContain("This is the graph as written; make another agent the default instead");
    expect(controls(host.tree, "preset-delete")).toHaveLength(0);
  });

  it("deleting the current default says what becomes the default", async () => {
    const { host, entryId } = await mount((id) => <PresetSheet entryId={id} close={() => undefined} />, "ada");
    click(host, "preset-row", 1); await host.settle();
    click(host, "preset-delete"); await host.settle();
    expect(flat(host.tree)).toContain(`New runs will use ${entryId}'s own agent`);
  });

  it("deleting an assistant that is not the default does not talk about a new default", async () => {
    const { host } = await mount((id) => <PresetSheet entryId={id} close={() => undefined} />, "ada");
    click(host, "preset-row", 2); await host.settle();
    click(host, "preset-delete"); await host.settle();
    expect(flat(host.tree)).not.toContain("New runs will use");
  });
});

describe("finding 7: a failed run caused by an assistant says so in words, with the raw message behind Details", () => {
  it("names the assistant, and puts the model's own message under Details", () => {
    const html = transcript(agentMessage({ status: "failed", text: "", error: "model_unknown: no model 'zzz'", preset: { id: "ada", name: "Ada", version: 1 } }));
    expect(html).toMatch(/Ada[^<]*could not run/);
    expect(html).toContain("<summary");
    expect(html).toMatch(/<details[^>]*>[\s\S]*Details[\s\S]*model_unknown: no model &#x27;zzz&#x27;/);
    expect(html.indexOf("could not run")).toBeLessThan(html.indexOf("model_unknown"));
  });

  it("leaves a failed run of the graph's own assistant as it was", () => {
    const html = transcript(agentMessage({ status: "failed", text: "", error: "boom" }));
    expect(html).not.toContain("<details");
    expect(html).toContain("boom");
  });
});

describe("finding 8: no 409 implicit wording", () => {
  it("a delete answered 409 implicit is not given its own words", () => {
    expect(deleteProblem(new StudioClientError(409, "implicit", "raw answer"))).toBe("raw answer");
    const source = readFileSync(fileURLToPath(new URL("./assistant-words.ts", import.meta.url)), "utf8");
    expect(source).not.toMatch(/implicit"/);
    expect(source).not.toContain("409");
  });
});
