// The model picker's "Keep for this conversation" and "Stop keeping" change the conversation (its PATCH: threads:update). For a
// caller whose list (info.caller.may) refuses that, both are off up front in the one refused-control look, with "Your role can't …"
// on its own line under each; choosing a model for the next run stays. A 403 that still comes back reads in the same voice.
// Deterministic component interactions with mocked serve answers; not browser evidence.
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioCallerAbility, type StudioInfo, type StudioPresetCatalog, type StudioThread } from "@omega/studio-protocol/client";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change, click, controls } from "./actions.test-helpers.js";
import { ModelPicker } from "./ModelPicker.js";

vi.mock("react", async (original) => (await import("./actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const infoFor = (may: readonly StudioCallerAbility[]): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "test" },
  project: { name: "p", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null },
  limits: { maxBodyBytes: 1048576, outputTruncationBytes: false }, caller: { name: "Vera Viewer", kind: "user", may }
} as StudioInfo);
const REASON = "Your role can't rename conversations or edit their metadata";
const VIEWERS = "Viewers can look but not change anything.";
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

async function mount(may: readonly StudioCallerAbility[], kept: string | null) {
  const entryId = `model-refused-${++sequence}`;
  const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
  vi.spyOn(connection.api, "info").mockResolvedValue(infoFor(may));
  await connection.probe();
  const catalog: StudioPresetCatalog = {
    protocol: "studio-presets/1", entryId, defaultPresetId: null, presets: [],
    options: { agents: [{ nodeId: "support", agentId: "support", model: "source-model", instructions: "x", tools: [], inline: false }], contextSchema: null, nodes: [], problems: [] }
  } as unknown as StudioPresetCatalog;
  vi.spyOn(connection.api, "presets").mockResolvedValue(catalog);
  vi.spyOn(connection.api, "send").mockImplementation((async () => ({ models: [{ id: "local:a", provider: "local", displayName: "Model A", available: true }] })) as never);
  vi.spyOn(connection.api, "getThread").mockImplementation(async () => ({ id: "t", entryId, name: "T", metadata: {}, model: kept } as unknown as StudioThread));
  const update = vi.spyOn(connection.api, "updateThread");
  const host = new ActionHost(() => <ConnectionProvider connection={connection}><ModelPicker entryId={entryId} threadId="t" /></ConnectionProvider>);
  hosts.push(host);
  await host.settle();
  return { host, update };
}
const decode = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
/** The control's own button, and what follows it: the reason must be the next element, a line of its own in the control's column. */
function followedBy(host: ActionHost, testId: string): { disabled: boolean; refused: boolean; title: string | undefined; before: string; next: string } {
  const page = decode(renderToStaticMarkup(host.tree as ReactElement));
  const at = page.indexOf(`data-testid="${testId}"`);
  expect(at, testId).toBeGreaterThan(-1);
  const open = page.lastIndexOf("<button", at);
  const tag = page.slice(open, page.indexOf(">", at));
  const end = page.indexOf("</button>", at) + "</button>".length;
  return {
    disabled: /\sdisabled=""/.test(tag), refused: /\sdata-refused="true"/.test(tag), title: /\stitle="([^"]*)"/.exec(tag)?.[1],
    before: page.slice(page.lastIndexOf("<", open - 1), open), next: page.slice(end, end + 200)
  };
}

describe("keeping a model for the conversation follows the caller's list", () => {
  it("a caller the list refuses changing conversations finds Keep for this conversation off, its reason on its own line under it", async () => {
    const { host } = await mount(["run"], null);
    change(host, "model-picker", "local:a"); await host.settle();
    const keep = followedBy(host, "keep-model");
    expect(keep).toMatchObject({ disabled: true, refused: true, title: REASON });
    expect(keep.before).toMatch(/^<span class="refused-control">$/);
    expect(keep.next).toMatch(new RegExp(`^<span class="[^"]*refused-line[^"]*" data-testid="refused-note">${REASON}</span>`));
  });

  it("and Stop keeping off the same way where the conversation keeps a model", async () => {
    const { host } = await mount(["run"], "local:a");
    const stop = followedBy(host, "stop-keeping-model");
    expect(stop).toMatchObject({ disabled: true, refused: true, title: REASON });
    expect(stop.next).toMatch(/^<span[^>]*refused-line[^>]*>Your role can't rename conversations/);
  });

  it("a caller the list allows it keeps the model, with no reason", async () => {
    const { host, update } = await mount(["run", "threads:update"], null);
    update.mockResolvedValue({ id: "t", model: "local:a" } as unknown as StudioThread);
    change(host, "model-picker", "local:a"); await host.settle();
    expect(followedBy(host, "keep-model")).toMatchObject({ disabled: false, refused: false, title: undefined });
    click(host, "keep-model"); await host.settle();
    expect(update).toHaveBeenCalledWith("t", { model: "local:a" });
  });

  it("a 403 that still comes back reads in the role's voice, the server's reason after it", async () => {
    const { host, update } = await mount(["run", "threads:update"], null);
    update.mockRejectedValue(new StudioClientError(403, "forbidden", VIEWERS));
    change(host, "model-picker", "local:a"); await host.settle();
    click(host, "keep-model"); await host.settle();
    const problem = controls(host.tree, "model-problem")[0]!;
    expect(problem.props.children).toBe(`${REASON}. ${VIEWERS}`);
  });
});
