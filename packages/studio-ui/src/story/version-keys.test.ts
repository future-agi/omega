// alt+← / alt+→ step a turn's versions (STUDIO-10X §6.4 item 2, §10; carried finding S1-r9: the keys did nothing).
import { describe, expect, it } from "vitest";
import type { Turn, TurnVersion } from "./turn-model.js";
import { versionMove, versionTarget } from "./version-keys.js";

const version = (runId: string, number: number): TurnVersion =>
  ({ runId, number, createdMs: number, relation: number === 1 ? "as-written" : "replay", parentNumber: number === 1 ? undefined : 1 });
const turn = (number: number, ...ids: string[]): Turn => ({ number, versions: ids.map((id, index) => version(id, index + 1)) } as unknown as Turn);

// Turn 1 has one version; turn 2 has three, v2 shown; turn 3 has two, v1 shown.
const t1 = turn(1, "a1");
const t2 = turn(2, "b1", "b2", "b3");
const t3 = turn(3, "c1", "c2");
const SHOWN = [{ turn: t1, version: t1.versions[0]! }, { turn: t2, version: t2.versions[1]! }, { turn: t3, version: t3.versions[0]! }];

describe("alt+← / alt+→ on the story", () => {
  it("steps the versions of the turn focus is in, either way", () => {
    expect(versionTarget(SHOWN, 2, "c1", "previous")).toBe("b1");
    expect(versionTarget(SHOWN, 2, "c1", "next")).toBe("b3");
  });

  it("with focus in no turn, acts on the turn the map shows, else the last turn shown", () => {
    expect(versionTarget(SHOWN, undefined, "b2", "next")).toBe("b3");
    expect(versionTarget(SHOWN, undefined, undefined, "next")).toBe("c2");
    expect(versionTarget(SHOWN, undefined, "elsewhere", "next")).toBe("c2");
  });

  it("goes nowhere past either end, or on a turn with one version (the browser keeps the keys then)", () => {
    expect(versionTarget(SHOWN, 3, undefined, "previous")).toBeUndefined();
    expect(versionTarget(SHOWN, 1, undefined, "next")).toBeUndefined();
    expect(versionTarget([{ turn: t2, version: t2.versions[2]! }], 2, undefined, "next")).toBeUndefined();
    expect(versionTarget([], undefined, undefined, "next")).toBeUndefined();
  });

  it("reads alt+← and alt+→ alone, never with another modifier or another key", () => {
    const key = (key: string, mods: Partial<Record<"altKey" | "metaKey" | "ctrlKey" | "shiftKey", boolean>> = {}) =>
      versionMove({ key, altKey: false, metaKey: false, ctrlKey: false, shiftKey: false, ...mods });
    expect([key("ArrowLeft", { altKey: true }), key("ArrowRight", { altKey: true })]).toEqual(["previous", "next"]);
    expect([key("ArrowLeft"), key("ArrowUp", { altKey: true }), key("ArrowLeft", { altKey: true, shiftKey: true }),
      key("ArrowRight", { altKey: true, metaKey: true }), key("ArrowRight", { altKey: true, ctrlKey: true })]).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});
