// One casing for the graph's own assistant: the entry's display name as written, once any screen has read it.
import { beforeEach, describe, expect, it, vi } from "vitest";

async function fresh() {
  vi.resetModules();
  const words = await import("./assistant-words.js");
  const name = await import("../story/agent-name.js");
  return { ...words, ...name };
}

describe("the graph's own assistant is named by the entry's display name", () => {
  beforeEach(() => { vi.resetModules(); });
  it("falls back to the id with nothing known", async () => {
    const { ownLabel, runSettingLabel, ranWithLabel } = await fresh();
    expect(ownLabel("support")).toBe("support's own agent");
    expect(runSettingLabel({ entryId: "support", preset: null })).toBe("support's own agent");
    expect(ranWithLabel("support", null)).toBe("support's own agent");
  });
  it("uses the known name when the caller passes none", async () => {
    const { agentName, ownLabel, runSettingLabel, ranWithLabel } = await fresh();
    agentName("support", "Support");
    expect(ownLabel("support")).toBe("Support's own agent");
    expect(runSettingLabel({ entryId: "support", preset: null })).toBe("Support's own agent");
    expect(ranWithLabel("support", null)).toBe("Support's own agent");
  });
  it("an empty name falls to the known name; a passed name wins", async () => {
    const { agentName, ownLabel } = await fresh();
    agentName("support", "Support");
    expect(ownLabel("support", "")).toBe("Support's own agent");
    expect(ownLabel("support", "Help desk")).toBe("Help desk's own agent");
  });
  it("a good read of the entry is remembered for every line", async () => {
    const { keptEntryLabel, ownLabel } = await fresh();
    const read = { label: "Support", loadError: null } as never;
    keptEntryLabel({}, 1, "support", read);
    expect(ownLabel("support")).toBe("Support's own agent");
  });
  it("a read whose file does not load is not remembered", async () => {
    const { keptEntryLabel, ownLabel } = await fresh();
    keptEntryLabel({}, 1, "support", { label: "support", loadError: "boom" } as never);
    expect(ownLabel("support")).toBe("support's own agent");
  });
});
