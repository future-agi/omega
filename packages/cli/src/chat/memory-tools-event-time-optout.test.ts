import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, readBitemporalEnvelope } from "@omega/core";
import { createChatMemoryTools, type ChatMemoryToolsDeps } from "./memory-tools.js";

const NOW = "2026-03-03T12:34:56.000Z";
const FACT = "Yesterday I moved to Cedar Hall.";

async function run(extra: Record<string, unknown>, facts: string[] = [FACT]) {
  const memory = new InMemoryMemoryStore();
  // Define each key on the deps object itself: a spread would run an accessor before the tool ever saw it.
  const deps = { memory, workspaceId: "optout-workspace", agentId: "optout-agent" } as ChatMemoryToolsDeps;
  for (const key of Object.keys(extra)) Object.defineProperty(deps, key, Object.getOwnPropertyDescriptor(extra, key)!);
  const tool = createChatMemoryTools(deps).find((entry) => entry.name === "remember")!;
  for (const fact of facts) await tool.execute({ fact }, {} as never);
  return (await memory.list("workspace")).map((record) => readBitemporalEnvelope(record.metadata));
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("remember event time: conversation autoEventTime default ON, fail-open opt-out", () => {
  it("no option stamps; own true stamps; weekday forms stamp too", async () => {
    expect((await run({}))[0]?.validFrom).toBe("2026-03-02T00:00:00.000Z");
    expect((await run({ autoEventTime: true }))[0]?.validFrom).toBe("2026-03-02T00:00:00.000Z");
    // 2026-03-03 is a Tuesday: last Saturday is 2026-02-28.
    expect((await run({}, ["We saw the play last Saturday."]))[0]?.validFrom).toBe("2026-02-28T00:00:00.000Z");
  });

  for (const value of [false, "false", "off", "0", "no", " FALSE ", "Off", " No\n"]) {
    it(`${JSON.stringify(value)} turns it off without a warning`, async () => {
      const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      expect((await run({ autoEventTime: value }))[0]).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    });
  }

  for (const value of ["maybe", "true", 0, 1, null, {}, "", "enabled"]) {
    it(`unrecognised ${JSON.stringify(value)} turns it off with one value-free warning per tool set`, async () => {
      const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      const envelopes = await run({ autoEventTime: value }, [FACT, "Yesterday I moved again."]);
      expect(envelopes).toEqual([undefined, undefined]);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  }

  it("an accessor is never invoked", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const getter = vi.fn(() => true);
    const deps: Record<string, unknown> = {};
    Object.defineProperty(deps, "autoEventTime", { get: getter, enumerable: true });
    expect((await run(deps))[0]).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
