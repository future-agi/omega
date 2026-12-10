// @vitest-environment jsdom
// The Assistants dialog offers Delete, "Use vN" and Make default from the caller's list (info.caller.may), like every other control:
// a caller whose list leaves out assistants:delete sees Delete off, and one without assistants:edit sees "Use vN" and Make default off
// (activating a version and choosing the default are the same assistants update decision on the server as a new version). Each is
// greyed with the shared refusal style and its reason in words under the label, the one wording from caller-may.ts. A caller whose list
// has them gets them enabled. Deterministic component rendering with a faked catalog; not browser evidence.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioPreset, StudioPresetCatalog } from "@omega/studio-protocol/client";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { PresetSheet } from "./PresetSheet.js";

const info = {
  server: { name: "omega serve" }, capabilities: ["presets"],
  caller: { may: [] as string[] }
};
const connection = { call: () => Promise.reject(new Error("no calls in this fixture")), get info() { return info; } };
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready", info } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready", info } })
}));
vi.mock("./PresetSearch.js", () => ({ PresetSearch: () => null }));
vi.mock("../add-model/ModelCreditsNote.js", () => ({ ModelCreditsNote: () => null }));

const AT = "2026-01-01T00:00:00Z";
const version = (n: number) => ({ version: n, config: {}, createdAt: AT, note: null, name: "Terse", description: null, entryId: "support" });
const terse: StudioPreset = {
  id: "terse", entryId: "support", name: "Terse", description: null, incarnation: "terse-i", activeVersion: 2, latestVersion: 2, default: false,
  createdAt: AT, updatedAt: AT, versions: [version(1), version(2)]
};
const catalog: StudioPresetCatalog = {
  protocol: "studio-presets/1", entryId: "support", defaultPresetId: null, presets: [terse],
  options: { agents: [], contextSchema: null, bridgeConfigurable: true, nodes: [], problems: [] }
};
const fake = vi.hoisted(() => ({ controls: undefined as unknown }));
vi.mock("./usePresets.js", () => ({ usePresets: () => fake.controls }));

let root: Root | undefined;
let host: HTMLElement | undefined;
const mount = async (element: ReactElement) => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(element); });
};
const control = (testId: string) => host!.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!;
const show = async (may: string[]) => {
  info.caller.may = may;
  await mount(<PresetSheet entryId="support" close={() => undefined} />);
};
beforeEach(() => {
  fake.controls = {
    catalog, hidden: [], problem: undefined, refused: {}, refuse: vi.fn(), chosen: terse, choose: vi.fn(), version: null, versionGone: undefined,
    chooseVersion: vi.fn(), ref: null, write: vi.fn(() => Promise.resolve())
  };
});
afterEach(async () => {
  if (root !== undefined) await act(async () => { root!.unmount(); });
  host?.remove(); root = undefined; host = undefined;
});

// A refused control's reason in words: inside the button, or on its own line in the control's wrapper (RefusedNote).
const noteOf = (button: HTMLButtonElement): Element | null =>
  button.querySelector(".refused-note") ?? button.closest(".refused-control")?.querySelector(".refused-note") ?? null;

const ACTIONS = [
  { testId: "preset-delete", reason: CALLER_REFUSED_REASON["assistants:delete"] },
  { testId: "preset-activate", reason: CALLER_REFUSED_REASON["assistants:edit"] },
  { testId: "preset-default", reason: CALLER_REFUSED_REASON["assistants:edit"] }
] as const;

describe("Assistants dialog actions gated by the caller's list", () => {
  it("turns Delete, Use vN and Make default off, with the role's reason in words, for a caller without assistants:edit and assistants:delete", async () => {
    await show(["run", "assistants:create"]);
    for (const { testId, reason } of ACTIONS) {
      const button = control(testId);
      expect(button, testId).not.toBeNull();
      expect(button.disabled, `${testId} disabled`).toBe(true);
      const note = noteOf(button);
      expect(note?.textContent, `${testId} says its reason in words`).toBe(reason);
    }
  });
  it("leaves them on, with no reason, for a caller whose list has assistants:edit and assistants:delete", async () => {
    await show(["run", "assistants:create", "assistants:edit", "assistants:delete"]);
    for (const { testId } of ACTIONS) {
      const button = control(testId);
      expect(button.disabled, `${testId} enabled`).toBe(false);
      expect(noteOf(button), testId).toBeNull();
    }
  });
  it("leaves them on where the server named no list (omega dev): the server decides on the attempt", async () => {
    const saved = info.caller;
    (info as { caller?: unknown }).caller = undefined;
    try {
      await mount(<PresetSheet entryId="support" close={() => undefined} />);
      for (const { testId } of ACTIONS) expect(control(testId).disabled, testId).toBe(false);
    } finally { info.caller = saved; }
  });
  it("turns Make default off on the graph's own assistant too, for a caller without assistants:edit", async () => {
    fake.controls = { ...(fake.controls as object), chosen: null, catalog: { ...catalog, defaultPresetId: "terse", presets: [{ ...terse, default: true }] } };
    await show(["run"]);
    const button = control("preset-default");
    expect(button.disabled).toBe(true);
    expect(noteOf(button)?.textContent).toBe(CALLER_REFUSED_REASON["assistants:edit"]);
  });
});
