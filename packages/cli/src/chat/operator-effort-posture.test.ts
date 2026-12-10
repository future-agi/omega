import { describe, expect, it } from "vitest";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { createDefaultChatOperatorState, type ChatOperatorState } from "./operator-state.js";
import { createOperatorControlSlashCommands } from "./operator-controls-surface.js";
import { applyExplicitEffortPosture, applyFastModePosture } from "./operator-effort-posture.js";

// ── GATE-RW-204 · QA-0130 ────────────────────────────────────────────────────────────────────────
//
// Acceptance: "fast mode temporarily uses low and restores prior posture". TEMPORARILY is the word
// under test. `/fast on` displaces whatever effort the operator explicitly selected; `/fast off`
// owes that exact posture back. Every prior walk of this journey started from the DEFAULT posture
// (medium), where restoring the displaced value and resetting to the default emit the same string —
// so the journey read green for months while the restore was really a reset. Every case below
// therefore starts from a NON-DEFAULT posture, the only vantage that tells the two apart.

function createHarness(): { readonly state: ChatOperatorState; run(line: string): void } {
  const state = createDefaultChatOperatorState();
  const commands = createOperatorControlSlashCommands({
    io: { stdout: { write: () => true } },
    json: true,
    rich: true,
    state
  });
  return {
    state,
    run(line: string): void {
      const token = line.trim().split(/\s+/, 1)[0] ?? "";
      const command = commands.find((candidate): candidate is ChatSlashCommand<unknown> =>
        candidate.name === token || (candidate.aliases ?? []).includes(token));
      if (command === undefined) {
        throw new Error(`No command for ${line}`);
      }
      void command.run(line, {});
    }
  };
}

function posture(state: ChatOperatorState): { effort: string; fastMode: boolean } {
  return { effort: state.effort, fastMode: state.fastMode };
}

describe("GATE-RW-204 — /fast restores the posture it displaced", () => {
  it("returns to an explicit /effort high instead of resetting to the default medium", () => {
    const h = createHarness();
    h.run("/effort high --json");
    expect(posture(h.state)).toEqual({ effort: "high", fastMode: false });

    h.run("/fast on --json");
    expect(posture(h.state)).toEqual({ effort: "low", fastMode: true });

    h.run("/fast off --json");
    expect(posture(h.state)).toEqual({ effort: "high", fastMode: false });
  });

  it("restores xhigh too — the restore reads the held posture, it does not hard-code one rung", () => {
    const h = createHarness();
    h.run("/effort xhigh --json");
    h.run("/fast on --json");
    h.run("/fast off --json");
    expect(posture(h.state)).toEqual({ effort: "xhigh", fastMode: false });
  });

  it("a repeated /fast on does not overwrite the held posture with low", () => {
    const h = createHarness();
    h.run("/effort high --json");
    h.run("/fast on --json");
    h.run("/fast on --json");
    h.run("/fast off --json");
    expect(posture(h.state)).toEqual({ effort: "high", fastMode: false });
  });

  it("an explicit /effort during fast mode replaces the held posture rather than being undone", () => {
    const h = createHarness();
    h.run("/effort high --json");
    h.run("/fast on --json");
    h.run("/effort xhigh --json");
    expect(posture(h.state)).toEqual({ effort: "xhigh", fastMode: false });
    h.run("/fast off --json");
    expect(posture(h.state)).toEqual({ effort: "xhigh", fastMode: false });
  });

  it("still lands on medium when fast mode displaced nothing — low was the explicit selection", () => {
    const h = createHarness();
    h.run("/effort low --json");
    expect(posture(h.state)).toEqual({ effort: "low", fastMode: true });
    h.run("/fast off --json");
    expect(posture(h.state)).toEqual({ effort: "medium", fastMode: false });
  });
});

describe("chat effort posture transitions", () => {
  const held = { fastMode: false, effort: "high", effortBeforeFast: undefined } as const;

  it("holds the displaced effort on entry and hands it back on exit", () => {
    const entered = applyFastModePosture(held, true);
    expect(entered).toEqual({ fastMode: true, effort: "low", effortBeforeFast: "high" });
    expect(applyFastModePosture(entered, false)).toEqual({ fastMode: false, effort: "high", effortBeforeFast: undefined });
  });

  it("holds nothing when low was already the posture — there is no deeper effort to owe back", () => {
    const entered = applyFastModePosture({ fastMode: true, effort: "low", effortBeforeFast: undefined }, true);
    expect(entered.effortBeforeFast).toBeUndefined();
    expect(applyFastModePosture(entered, false)).toEqual({ fastMode: false, effort: "medium", effortBeforeFast: undefined });
  });

  it("leaves a non-low posture alone when fast mode was never on", () => {
    expect(applyFastModePosture(held, false)).toEqual({ fastMode: false, effort: "high", effortBeforeFast: undefined });
  });

  it("drops the held posture when the operator selects an effort explicitly", () => {
    expect(applyExplicitEffortPosture("xhigh")).toEqual({ fastMode: false, effort: "xhigh", effortBeforeFast: undefined });
    expect(applyExplicitEffortPosture("low")).toEqual({ fastMode: true, effort: "low", effortBeforeFast: undefined });
  });
});
