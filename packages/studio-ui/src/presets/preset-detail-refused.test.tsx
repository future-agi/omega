// @vitest-environment jsdom
// The Assistants sheet follows the caller's list (info.caller.may). An assistant's Edit, Make default and Use vN (assistants:edit),
// Delete (assistants:delete) and Duplicate (assistants:create) are off up front for a caller the list refuses them, each in the one
// refused-control look with "Your role can't …" on its own line under it; New assistant too. A 403 that still comes back reads in
// that one voice ("Your role can't …", the server's reason after it), not "needs the operator's permission on this server"; only
// with no list is the old sentence said. The empty sheet's copy hedges ("if this server refuses…") only when there is no list.
// Deterministic component interactions with a mocked connection and preset store; not browser evidence.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioCallerAbility, type StudioPreset, type StudioPresetCatalog } from "@omega/studio-protocol/client";
import { PresetDetail } from "./PresetDetail.js";
import { PresetSheet } from "./PresetSheet.js";

const h = vi.hoisted(() => ({
  may: undefined as readonly string[] | undefined,
  presets: undefined as unknown,
  setDefaultPreset: vi.fn(),
  refused: {} as Record<string, string>
}));
vi.mock("../connection/ConnectionProvider.js", () => {
  const api = { searchPresets: async () => ({ presets: [], total: 0 }), countPresets: async () => ({ count: 0 }), entries: async () => ({ entries: [] }) };
  const connection = {
    get info() { return { server: { name: "omega serve" }, capabilities: ["presets"], caller: h.may === undefined ? undefined : { name: "Vera", kind: "user", may: h.may } }; },
    call: <T,>(read: (client: typeof api) => Promise<T>) => read(api)
  };
  return {
    useConnection: () => ({ connection, epoch: 1, gate: { kind: "ready", info: connection.info } }),
    useOptionalConnection: () => ({ connection, epoch: 1, gate: { kind: "ready", info: connection.info } })
  };
});
vi.mock("./usePresets.js", () => ({ usePresets: () => h.presets }));
vi.mock("../add-model/ModelCreditsNote.js", () => ({ ModelCreditsNote: () => null }));

const AT = "2026-01-01T00:00:00Z";
const version = (n: number) => ({ version: n, config: {}, createdAt: AT, note: `v${n}`, name: "Support", description: null, entryId: "entry" });
const support: StudioPreset = {
  id: "support", entryId: "entry", name: "Support", description: null, incarnation: "support-i", activeVersion: 2, latestVersion: 2, default: false, createdAt: AT, updatedAt: AT,
  versions: [version(1), version(2)]
};
const options = { agents: [{ nodeId: "draft", agentId: "writer", model: "m1", instructions: "Answer.", tools: null, inline: false }], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] };
const catalogOf = (presets: readonly StudioPreset[]) => ({ protocol: "studio-presets/1", entryId: "entry", defaultPresetId: null, presets, options }) as unknown as StudioPresetCatalog;
const SCOPED = "A scoped caller cannot change the default.";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; h.refused = {}; h.setDefaultPreset.mockReset(); });

async function show(may: readonly StudioCallerAbility[] | undefined, view: "detail" | "sheet", presets: readonly StudioPreset[] = [support]): Promise<void> {
  h.may = may;
  const catalog = catalogOf(presets);
  h.presets = {
    catalog, problem: undefined, chosen: presets[0] ?? null, choose: vi.fn(), version: null, versionGone: undefined, chooseVersion: vi.fn(), ref: null, hidden: [],
    get refused() { return h.refused; }, refuse: (action: string, reason: string) => { h.refused = { ...h.refused, [action]: reason }; },
    write: <T,>(call: (api: { setDefaultPreset: typeof h.setDefaultPreset }) => Promise<T>) => call(h)
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(view === "detail"
    ? <PresetDetail entryId="entry" preset={presets[0] ?? null} options={catalog.options} onEdit={() => undefined} />
    : <PresetSheet entryId="entry" close={() => undefined} />));
}
const q = (testId: string) => host!.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
function expectRefused(control: HTMLButtonElement | null, reason: string): void {
  expect(control, "the control is drawn").not.toBeNull();
  expect(control!.disabled).toBe(true);
  expect(control!.hasAttribute("data-refused")).toBe(true);
  expect(control!.getAttribute("title")).toBe(reason);
  expect(control!.parentElement!.classList.contains("refused-control")).toBe(true);
  expect(control!.nextElementSibling?.classList.contains("refused-line")).toBe(true);
  expect(control!.nextElementSibling?.textContent).toBe(reason);
}

describe("an assistant's actions follow the caller's list", () => {
  it("a viewer finds Edit, Use vN, Delete and Duplicate off, each with its reason on its own line under it, and Make default off with its reason", async () => {
    await show([], "detail");
    expectRefused(q("preset-edit"), "Your role can't edit agents");
    expectRefused(q("preset-activate"), "Your role can't edit agents");
    expectRefused(q("preset-delete"), "Your role can't delete agents");
    expectRefused(q("preset-duplicate"), "Your role can't create agents");
    const makeDefault = q("preset-default")!;
    expect(makeDefault.disabled).toBe(true);
    expect(makeDefault.getAttribute("aria-disabled")).toBe("true");
    expect(makeDefault.getAttribute("title")).toBe("Your role can't edit agents");
    expect(makeDefault.querySelector(".refused-note")?.textContent).toBe("Your role can't edit agents");
  });

  it("an editor's actions are live, with no reason", async () => {
    await show(["assistants:create", "assistants:edit", "assistants:delete"], "detail");
    for (const testId of ["preset-edit", "preset-activate", "preset-delete", "preset-duplicate", "preset-default"]) expect(q(testId)!.disabled, testId).toBe(false);
    expect(host!.textContent).not.toContain("Your role can't");
  });

  it("a 403 that still comes back on Make default reads in the role's voice, the server's reason after it, and keeps it off with that line", async () => {
    h.setDefaultPreset.mockRejectedValue(new StudioClientError(403, "forbidden", SCOPED));
    await show(["assistants:edit"], "detail");
    await act(async () => { q("preset-default")!.click(); });
    await act(async () => { await Promise.resolve(); });
    const problem = host!.querySelector('[data-testid="preset-problem"]')!.textContent;
    expect(problem).toBe(`Your role can't edit agents. ${SCOPED}`);
    expect(problem).not.toContain("operator's permission");
    expect(h.refused["default"]).toBe(`Your role can't edit agents. ${SCOPED}`);
  });

  it("where the server named no list, a 403 keeps the sentence that says nothing was changed", async () => {
    h.setDefaultPreset.mockRejectedValue(new StudioClientError(403, "forbidden", SCOPED));
    await show(undefined, "detail");
    await act(async () => { q("preset-default")!.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(host!.querySelector('[data-testid="preset-problem"]')!.textContent).toContain("nothing was changed");
  });
});

describe("the Assistants sheet's New assistant and its empty-list copy follow the caller's list", () => {
  it("a viewer's New assistant is off with its reason on its own line under it, and the copy adds no hedge", async () => {
    await show([], "sheet", []);
    expectRefused(q("preset-new"), "Your role can't create agents");
    const note = host!.querySelector('[data-testid="preset-none-visible"]')!.textContent!;
    expect(note).toMatch(/No saved agents in your view/);
    expect(note).not.toMatch(/Create one|if this server refuses/);
  });

  it("a caller the list allows creating is told plainly how, with no 'if this server refuses'", async () => {
    await show(["assistants:create"], "sheet", []);
    const note = host!.querySelector('[data-testid="preset-none-visible"]')!.textContent!;
    expect(note).toMatch(/Create one with New agent below\.$/);
    expect(note).not.toContain("if this server refuses");
  });

  it("only where the server named no list does the copy keep the hedge", async () => {
    await show(undefined, "sheet", []);
    expect(host!.querySelector('[data-testid="preset-none-visible"]')!.textContent).toContain("if this server refuses");
  });
});
