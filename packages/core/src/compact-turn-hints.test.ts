import { describe, expect, it } from "vitest";
import { createEmbodimentProfile } from "./index.js";
import { census, runCensus } from "./history-census.fixture.js";
import { compactTurnHints, newTurnHintMemory } from "./turn-hint-compaction.js";
import type { Message } from "./types.js";

// Step 0 (root cause), measured on the fixture in history-census.fixture.ts: a long-horizon loop of 8 tool turns on the
// real Anthropic provider (caching on, claude-opus-5-5) with the embodiment organ on, as the harness agent runs it.
// The third message of every turn is the memory-recall hint: `embodiment.beforeTurn` returns `recallAddendum`
// (runtime.ts, the embodiment block before the turn's request) when the profile lists episodes that stand in the request, `keepTurnHints` writes it into the transcript so the next
// request carries it byte for byte (runtime.ts keepTurnHints), and models.ts `splitAnthropicSystemWithTurnHints` sends it
// as a `{ role: "system" }` entry after the tool results. The recall lists the same episodes again, re-ranked, every turn.
// `compactTurnHints` (default off) writes only the lines an earlier hint did not carry, inside the user turn.

let tick = 0;
const embodiment = () => {
  tick = 0;
  const clock = () => 1_700_000_000_000 + (tick += 1_000);
  // a fixed clock: the memory ranks by activation, which reads the time
  const profile = createEmbodimentProfile({ enabled: true, memory: { now: clock, lifecycle: { now: clock, backend: { now: clock } } } })!;
  // The runtime names its request for the turn it hands over, and what stands there is not recalled. These tests are about hints that come
  // with every turn, so this profile gets a copy without that name and recalls every episode, as a profile of the host's own may.
  return { ...profile, beforeTurn: (turn: Parameters<typeof profile.beforeTurn>[0]) => profile.beforeTurn({ ...turn }) };
};
const run = (compact: boolean | undefined) =>
  runCensus({ turns: 8, runtimeOptions: { embodiment: embodiment(), ...(compact === undefined ? {} : { compactTurnHints: compact }) } });

const stripMarkers = (messages: any[]): string[] => messages.map((message) => JSON.stringify(message, (key, value) => (key === "cache_control" ? undefined : value)));
const growth = (bodies: any[]): number[] => bodies.slice(1).map((body, index) => body.messages.length - bodies[index].messages.length);
const lineCount = (body: any, needle: string): number => (JSON.stringify(body.messages).match(new RegExp(needle, "g")) ?? []).length;

describe("compactTurnHints: the third message of a turn is the memory-recall hint", () => {
  it("step 0: without the option every turn adds three messages (assistant, tool results, hint entry)", async () => {
    const result = await run(undefined);
    expect(growth(result.bodies).slice(1, 7)).toEqual([3, 3, 3, 3, 3, 3]);
    const roles = census(result.bodies)[6]!.roles;
    expect(roles).toContain("aus");
    expect(JSON.stringify(result.bodies[6].messages.filter((message: any) => message.role === "system"))).toContain("[MEMORY CONTEXT");
  });

  it("(a) with the option on every turn adds two messages", async () => {
    const result = await run(true);
    expect(growth(result.bodies).slice(1, 7)).toEqual([2, 2, 2, 2, 2, 2]);
    expect(result.bodies.every((body) => body.messages.every((message: any) => message.role !== "system"))).toBe(true);
  });

  it("(b) with the option on an episode the model has been shown is not shown again", async () => {
    const off = await run(false);
    const on = await run(true);
    const lastOff = off.bodies[off.bodies.length - 2];
    const lastOn = on.bodies[on.bodies.length - 2];
    expect(lineCount(lastOff, "Turn 0: ")).toBeGreaterThan(2);
    expect(lineCount(lastOn, "Turn 0: ")).toBe(1);
    expect(JSON.stringify(lastOn.messages).length).toBeLessThan(JSON.stringify(lastOff.messages).length);
  });

  it("(c) with the option on request N is a byte prefix of request N+1, cache markers aside", async () => {
    const result = await run(true);
    for (let index = 1; index < result.bodies.length - 1; index += 1) {
      const before = stripMarkers(result.bodies[index].messages);
      const after = stripMarkers(result.bodies[index + 1].messages);
      expect(after.slice(0, before.length), `request ${index} -> ${index + 1}`).toEqual(before);
    }
  });

  it("(e) with the option off or absent the requests are byte-identical", async () => {
    const absent = await run(undefined);
    const off = await run(false);
    expect(JSON.stringify(off.bodies)).toBe(JSON.stringify(absent.bodies));
  });

  it("(f) the final answer and the tool calls are the same with the option on and off", async () => {
    const off = await run(false);
    const on = await run(true);
    expect(on.answer).toBe(off.answer);
    expect(on.toolCalls).toEqual(off.toolCalls);
  });
});

describe("compactTurnHints: the line rule", () => {
  const hint = (content: string): Message => ({ role: "system", content });
  const recall = (...lines: string[]): string => ["[MEMORY CONTEXT — prior turns of this task]", ...lines, "[END MEMORY CONTEXT]"].join("\n");

  it("drops a line an earlier hint carried, whatever its rank tag says, and keeps the framing for what is new", () => {
    const memory = newTurnHintMemory();
    const first = compactTurnHints([hint(recall("• [1/2 | top] Turn 0: read a", "• [2/2 | #2] Turn 1: read b"))], memory);
    expect(first).toHaveLength(1);
    const second = compactTurnHints([hint(recall("• [1/3 | top] Turn 1: read b", "• [2/3 | #2] Turn 0: read a", "• [3/3 | #3] Turn 2: read c"))], memory);
    expect(second.map((message) => message.content)).toEqual([recall("• [3/3 | #3] Turn 2: read c")]);
    expect(second[0]!.metadata).toMatchObject({ omegaTurnHintInline: true });
  });

  it("drops a hint with nothing new, and keeps a one-line hint that changed", () => {
    const memory = newTurnHintMemory();
    compactTurnHints([hint("[BUDGET] 2 turns remain.")], memory);
    expect(compactTurnHints([hint("[BUDGET] 2 turns remain.")], memory)).toEqual([]);
    expect(compactTurnHints([hint("[BUDGET] 1 turn remains.")], memory)).toHaveLength(1);
  });

  it("passes a message that is not a plain-text system hint through unchanged", () => {
    const user: Message = { role: "user", content: "go" };
    expect(compactTurnHints([user], newTurnHintMemory())).toEqual([user]);
  });
});
