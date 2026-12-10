// @vitest-environment jsdom
// Settings for a node and a node's gear follow the caller's list (info.caller.may): Save writes an assistant (a new one,
// assistants:create, while the graph runs as written; else the chosen one's next version, assistants:edit). A caller the list
// refuses that write reads the settings and cannot change them: every field is read-only or off, and Save is drawn off in the one
// refused-control look with "Your role can't …" on its own line under it. A 403 that still comes back reads in the same voice.
// Deterministic component interactions with a mocked connection and preset store; not browser evidence.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioCallerAbility, type StudioPreset, type StudioPresetCatalog } from "@omega/studio-protocol/client";
import { NodeGear } from "./NodeGear.js";
import { NodeSettings } from "./NodeSettings.js";

const h = vi.hoisted(() => ({
  may: undefined as readonly string[] | undefined,
  presets: undefined as unknown,
  createPreset: vi.fn(),
  createPresetVersion: vi.fn()
}));
vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = { get info() { return { server: { name: "omega serve" }, capabilities: ["presets"], caller: h.may === undefined ? undefined : { name: "Vera", kind: "user", may: h.may } }; } };
  const value = { connection, epoch: 1, gate: { kind: "ready", info: connection.info } };
  return { useConnection: () => value, useOptionalConnection: () => value };
});
vi.mock("./usePresets.js", () => ({ usePresets: () => h.presets }));
vi.mock("./useModelKeys.js", () => ({ useModelKeys: () => undefined }));
vi.mock("../add-model/ModelCreditsNote.js", () => ({ ModelCreditsNote: () => null }));
vi.mock("../fork/RerunFromStep.js", () => ({ RerunFromStep: () => null }));

const AT = "2026-01-01T00:00:00Z";
const support: StudioPreset = {
  id: "support", entryId: "entry", name: "Support", description: null, incarnation: "support-i", activeVersion: 1, latestVersion: 1, default: false, createdAt: AT, updatedAt: AT,
  versions: [{ version: 1, config: {}, createdAt: AT, note: null, name: "Support", description: null, entryId: "entry" }]
};
const catalog: StudioPresetCatalog = {
  protocol: "studio-presets/1", entryId: "entry", defaultPresetId: null, presets: [support],
  options: {
    agents: [{ nodeId: "draft", agentId: "writer", model: "m1", instructions: "Answer.", tools: ["search"], inline: false }],
    contextSchema: null, bridgeConfigurable: true, problems: [],
    nodes: [{ nodeId: "draft", schema: { type: "object", properties: { tone: { type: "string", title: "Tone" }, strict: { type: "boolean", title: "Strict" } } } }]
  }
} as unknown as StudioPresetCatalog;
const VIEWERS = "Viewers can look but not change anything.";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { h.createPreset.mockReset(); h.createPresetVersion.mockReset(); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

async function show(view: ReactElement, may: readonly StudioCallerAbility[] | undefined, chosen: StudioPreset | null): Promise<HTMLElement> {
  h.may = may;
  h.presets = {
    catalog, problem: undefined, chosen, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(), ref: null, hidden: [], refused: undefined,
    write: <T,>(call: (api: { createPreset: typeof h.createPreset; createPresetVersion: typeof h.createPresetVersion }) => Promise<T>) => call(h)
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(view));
  return host;
}
const settings = () => <NodeSettings entryId="entry" nodeId="draft" graph={undefined} run={undefined} where={undefined} close={() => undefined} openRun={() => undefined} />;
const gear = () => <NodeGear entryId="entry" nodeId="draft" />;
const q = <T extends Element = HTMLElement>(testId: string) => host!.querySelector<T & HTMLElement>(`[data-testid="${testId}"]`);
/** The control is off in the one refused look, with its reason as its title and in words on the line right under it. */
function expectRefused(control: HTMLElement | null, reason: string): void {
  expect(control, "the control is drawn").not.toBeNull();
  expect((control as HTMLButtonElement).disabled).toBe(true);
  expect(control!.hasAttribute("data-refused")).toBe(true);
  expect(control!.getAttribute("title")).toBe(reason);
  expect(control!.parentElement!.classList.contains("refused-control")).toBe(true);
  const note = control!.nextElementSibling;
  expect(note?.classList.contains("refused-line")).toBe(true);
  expect(note?.textContent).toBe(reason);
}

describe("Settings for a node follows the caller's list", () => {
  it("a viewer reads the settings but every field is read-only, and Save is off with its reason under it (as written: create)", async () => {
    await show(settings(), [], null);
    for (const field of ["settings-model", "settings-temperature", "settings-instructions"]) expect(q<HTMLInputElement>(field)!.readOnly, field).toBe(true);
    expect(q<HTMLFieldSetElement>("settings-tools")!.disabled).toBe(true);
    expectRefused(q("settings-save"), "Your role can't create agents");
    expect(q("settings-discard")).toBeNull();
  });

  it("with an assistant chosen, Save is the next version, so a caller who may create but not edit finds it off for editing", async () => {
    await show(settings(), ["assistants:create"], support);
    expectRefused(q("settings-save"), "Your role can't edit agents");
    expect(q<HTMLTextAreaElement>("settings-instructions")!.readOnly).toBe(true);
  });

  it("an editor's fields are live and Save shows only once something changed, with no reason", async () => {
    await show(settings(), ["assistants:create", "assistants:edit"], support);
    expect(q<HTMLTextAreaElement>("settings-instructions")!.readOnly).toBe(false);
    expect(q("settings-save")).toBeNull();
    expect(host!.textContent).not.toContain("Your role can't");
  });

  it("a 403 that still comes back on Save reads in the role's voice, the server's reason after it", async () => {
    h.createPresetVersion.mockRejectedValue(new StudioClientError(403, "forbidden", VIEWERS));
    await show(settings(), ["assistants:edit"], support);
    const box = q<HTMLTextAreaElement>("settings-instructions")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Answer in one line.");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { q<HTMLButtonElement>("settings-save")!.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(q("settings-problem")?.textContent).toBe(`Your role can't edit agents. ${VIEWERS}`);
  });
});

describe("a node's gear follows the caller's list", () => {
  it("a viewer sees the values with every field off, and Save off with its reason under it", async () => {
    await show(gear(), [], support);
    const fields = [...host!.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-testid="gear-field"]')];
    expect(fields).toHaveLength(2);
    for (const field of fields) expect(field instanceof HTMLSelectElement ? field.disabled : field.readOnly, field.dataset.field).toBe(true);
    expectRefused(q("gear-save"), "Your role can't edit agents");
  });

  it("as written, Save makes a new assistant, so it is off for a caller the list refuses creating", async () => {
    await show(gear(), ["assistants:edit"], null);
    expectRefused(q("gear-save"), "Your role can't create agents");
  });

  it("an editor's gear is live", async () => {
    await show(gear(), ["assistants:create", "assistants:edit"], support);
    expect(q<HTMLButtonElement>("gear-save")!.disabled).toBe(false);
    expect(host!.textContent).not.toContain("Your role can't");
  });

  it("a 403 that still comes back on Save reads in the role's voice", async () => {
    h.createPresetVersion.mockRejectedValue(new StudioClientError(403, "forbidden", VIEWERS));
    await show(gear(), ["assistants:edit"], support);
    await act(async () => { q<HTMLButtonElement>("gear-save")!.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(q("gear-problem")?.textContent).toBe(`Your role can't edit agents. ${VIEWERS}`);
  });
});
