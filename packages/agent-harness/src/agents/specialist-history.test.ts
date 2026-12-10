import { describe, expect, it } from "vitest";
import type { Message } from "@omega/core";

const exchange = (label: string): Message[] => [{ role: "user", content: `Task ${label}.` }, { role: "assistant", content: `Answer ${label}.` }];
const limits = { maxExchanges: 2, maxBytes: 1024 };
// Resolve inside each case so the tests-only revision reports missing implementation by test name.
const historyModule = "./specialist-history.js";

describe("bounded specialist history", () => {
  it("retains a suffix of whole exchanges, never stale system or developer instructions", async () => {
    const { boundSpecialistHistory } = await import(historyModule);
    const input: Message[] = [{ role: "system", content: "Old system." }, { role: "developer", content: "Old instructions." },
      ...exchange("one"), ...exchange("two"), ...exchange("three")];
    const before = structuredClone(input);
    expect(boundSpecialistHistory(input, limits)).toEqual([...exchange("two"), ...exchange("three")]);
    expect(input).toEqual(before);
  });

  it("keeps tool-call/result pairs inside an exchange and drops them together", async () => {
    const { boundSpecialistHistory } = await import(historyModule);
    const tools: Message[] = [{ role: "user", content: "Tool task." }, { role: "assistant", content: "", toolCalls: [
      { id: "paired", name: "file_list", arguments: { path: "." } }] }, { role: "tool", toolCallId: "paired", content: "listed" },
      { role: "assistant", content: "Finished." }];
    expect(boundSpecialistHistory([...exchange("old"), ...tools], { ...limits, maxExchanges: 1 })).toEqual(tools);
    expect(boundSpecialistHistory([...tools, ...exchange("new")], { ...limits, maxExchanges: 1 })).toEqual(exchange("new"));
  });

  it("counts serialized UTF-8 bytes and drops an oversized newest exchange rather than clipping messages", async () => {
    const { boundSpecialistHistory } = await import(historyModule);
    const oversized: Message[] = [{ role: "user", content: "Task." }, { role: "assistant", content: "界".repeat(400) }];
    expect(JSON.stringify(oversized).length).toBeLessThan(1024);
    expect(Buffer.byteLength(JSON.stringify(oversized), "utf8")).toBeGreaterThan(1024);
    expect(boundSpecialistHistory([...exchange("old"), ...oversized], limits)).toEqual([]);
    const recent = exchange("new");
    const exactBytes = Buffer.byteLength(JSON.stringify(recent), "utf8");
    expect(boundSpecialistHistory([...exchange("old"), ...recent], { maxExchanges: 2, maxBytes: exactBytes })).toEqual(recent);
  });

  it("returns detached messages so a host store and the runtime cannot mutate one another's history", async () => {
    const { boundSpecialistHistory } = await import(historyModule);
    const input = exchange("one");
    const bounded = boundSpecialistHistory(input, limits);
    expect(bounded).toEqual(input);
    expect(bounded[0]).not.toBe(input[0]);
  });

  it.each([
    { maxExchanges: 0 }, { maxExchanges: 1.5 }, { maxExchanges: 65 },
    { maxBytes: 0 }, { maxBytes: Infinity }, { maxBytes: 2_000_001 }
  ])("validates finite host history bounds (%j)", async (bounds) => {
    const { resolveSpecialistHistory } = await import(historyModule);
    expect(() => resolveSpecialistHistory({ load: async () => [], save: async () => undefined, ...bounds })).toThrow(/history\.(?:maxExchanges|maxBytes)/);
  });
});
