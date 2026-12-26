import { describe, expect, it } from "vitest";
import {
  defineTool,
  InMemoryTraceSink,
  type JsonValue,
  type ModelProvider,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
  type ToolResult,
} from "./index.js";
import { RunNews } from "./run-news.js";

/** The thresholds of the chat and of Omega Agents (agent-harness profiles.ts). */
const THRESHOLDS = {
  compactAtTokenFraction: 0.99,
  consolidateAtEpisodicPressure: 1_000_000,
  stuckRepeatCount: 4,
  stallTurns: 6,
  maxFreshStarts: 3,
} as const;

type Step = { readonly do: string; readonly says: JsonValue | Error };

/** A run whose model makes these steps, one call each, and then answers. */
async function run(steps: readonly Step[]) {
  const trace = new InMemoryTraceSink();
  let at = 0;
  const model: ModelProvider = {
    id: "steps",
    supports: ["text"],
    generate: async () => {
      const step = steps[at];
      if (step === undefined) return { content: "All done." };
      return {
        content: "",
        toolCalls: [{ id: `call_${at}`, name: "shell", arguments: { command: step.do } }],
      };
    },
  };
  const shell = defineTool({
    name: "shell",
    description: "Runs a command.",
    inputSchema: { type: "object", properties: { command: { type: "string" } } },
    async execute() {
      const { says } = steps[at++]!;
      if (says instanceof Error) throw says;
      return says;
    },
  });
  const contextManager = new RuntimeContextManager({
    thresholds: THRESHOLDS,
    windowMax: 1_000_000,
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register(shell),
    trace,
    maxTurns: steps.length + 5,
    contextManager,
  });
  const output = await runtime.run(
    {
      id: "a",
      name: "A",
      instructions: "Work.",
      model: "steps",
      tools: ["shell"],
      sandbox: { mode: "none" },
    },
    { input: "Go." },
  );
  const count = (kind: string) => trace.events.filter((event) => event.kind === kind).length;
  return {
    steps: at,
    answer: output.content,
    freshStarts: count("context.fresh_start"),
    ended: count("context.escalated"),
  };
}
const times = (count: number, step: (index: number) => Step): Step[] =>
  Array.from({ length: count }, (_, index) => step(index));

describe("a run of many steps and the context manager", { timeout: 60_000 }, () => {
  it("goes on while it looks at something that changes", async () => {
    const looks = times(120, (at) => ({ do: "tail build.log", says: { stdout: `line ${at}` } }));
    expect(await run(looks)).toEqual({
      steps: 120,
      answer: "All done.",
      freshStarts: 0,
      ended: 0,
    });
  });

  it("counts its fresh starts from the beginning once it got on, so a long run is not ended", async () => {
    // Four looks at the same thing after every 26 steps, 15 times.
    const long = times(450, (at) =>
      at % 30 >= 26
        ? { do: "git status", says: { stdout: "clean" } }
        : { do: `step ${at}`, says: { stdout: `did ${at}` } },
    );
    const { freshStarts, ...rest } = await run(long);
    expect(rest).toEqual({ steps: 450, answer: "All done.", ended: 0 });
    expect(freshStarts).toBeGreaterThan(3);
  });

  it("goes on after a few steps that each failed for a reason of their own", async () => {
    const missing = times(30, (at) => ({ do: `cat ${at}`, says: new Error(`No file ${at}`) }));
    expect(await run([...missing, { do: "ls", says: { stdout: "a b" } }])).toMatchObject({
      steps: 31,
      answer: "All done.",
      ended: 0,
    });
  });

  it("still ends a circle: the same call with the same outcome, whatever its clock says", async () => {
    const circle = times(100, (at) => ({
      do: "npm test",
      says: {
        stdout: `1 failed\n10:${10 + (at % 50)} done\n\u001b[32m${at}.2s\u001b[39m Duration ${at}.2s, at 10:${10 + (at % 50)}`,
        durationMs: at * 7,
        exitCode: 1,
      },
    }));
    expect(await run(circle)).toEqual({ steps: 16, answer: "", freshStarts: 3, ended: 1 });
  });

  it("still ends a circle that begins with the same look each time", async () => {
    const circle = times(200, (at) =>
      at % 5 === 0
        ? { do: "cat a.ts", says: { stdout: "const a = 1;" } }
        : { do: "npm test", says: { stdout: "1 failed" } },
    );
    expect(await run(circle)).toMatchObject({ freshStarts: 3, ended: 1, steps: 20 });
  });

  it("ends the same quick call some day, also when each outcome is new", async () => {
    const loop = times(1_500, (at) => ({ do: "ls -t /tmp", says: { stdout: `omega-${at}` } }));
    expect(await run(loop)).toEqual({ steps: 1_204, answer: "", freshStarts: 3, ended: 1 });
  });

  it("goes on while it reads everything a second time", async () => {
    const twice = times(400, (at) => ({
      do: `cat ${at % 200}`,
      says: { stdout: `text ${at % 200}` },
    }));
    expect(await run(twice)).toEqual({ steps: 400, answer: "All done.", freshStarts: 0, ended: 0 });
  });

  it("ends a circle of several steps", async () => {
    const circle = times(400, (at) => ({
      do: `look ${at % 3}`,
      says: { stdout: `the same ${at % 3}` },
    }));
    // The first round is news. Each time, one more round says which steps come back, and 36 turns bring them.
    expect(await run(circle)).toEqual({ steps: 159, answer: "", freshStarts: 3, ended: 1 });
  });

  it("still ends steps that all fail with the same words, and in the end those with new words", async () => {
    const refused = times(100, (at) => ({ do: `cat ${at}`, says: new Error("Not allowed") }));
    // The first refusal is news.
    expect(await run(refused)).toMatchObject({ steps: 25, ended: 1 });
    const missing = times(400, (at) => ({ do: `cat ${at}`, says: new Error(`No file ${at}`) }));
    expect(await run(missing)).toMatchObject({ steps: 48, ended: 1 });
  });
});

describe("RunNews", () => {
  const manager = () => ({ freshStarts: new Map([["r", 2]]) }) as unknown as RuntimeContextManager;
  const result = (content: JsonValue, more: Partial<ToolResult> = {}): ToolResult => ({
    id: "c",
    name: "shell",
    ok: true,
    content,
    ...more,
  });

  it("counts a turn that waited for a tenth, and for next to nothing when it saw something new", () => {
    const news = new RunNews();
    const look = (text: string) =>
      news.observe(["shell:tail"], [result(text)], 30_000, manager(), "r");
    expect(look("building")).toEqual({
      repeatCount: 1,
      repeatedKey: "shell:tail",
      turnsSinceProgress: 0,
    });
    for (let at = 0; at < 29; at += 1) look("building");
    expect(look("building")).toMatchObject({ repeatCount: 4, turnsSinceProgress: 3 });
    for (let at = 0; at < 200; at += 1) look(`building, ${at} files`);
    expect(look("building, all files")).toMatchObject({ repeatCount: 4, turnsSinceProgress: 0 });
  });

  it("counts a failure with new words for a half, and for a tenth when its tools took long", () => {
    const turnsUntilStalled = (tookMs: number) => {
      const news = new RunNews();
      for (let at = 1; ; at += 1) {
        const failed = result(null, { ok: false, error: `Reason ${at}` });
        const { turnsSinceProgress } = news.observe([`shell:${at}`], [failed], tookMs, manager(), "r");
        if (turnsSinceProgress >= 6) return at;
      }
    };
    expect([turnsUntilStalled(5), turnsUntilStalled(30_000)]).toEqual([12, 60]);
  });

  it("has patience with a wait and the look after it, in one call or in two", () => {
    const news = new RunNews();
    let turns = 0;
    const isStalled = (call: string, text: string, tookMs: number) =>
      news.observe([call], [result(text)], tookMs, manager(), "r").turnsSinceProgress >= 6;
    while (
      turns < 5_000 &&
      !isStalled("shell:sleep 5", "", 5_000) &&
      !isStalled("shell:status", "running", 5)
    )
      turns += 2;
    expect(turns).toBeGreaterThan(300);
    expect(turns).toBeLessThan(400);
    const one = new RunNews();
    const look = () =>
      one.observe(["shell:sleep 5; status"], [result("running")], 5_000, manager(), "r");
    for (let at = 0; at < 29; at += 1) look();
    expect([look().repeatCount, look().repeatCount]).toEqual([3, 4]);
  });

  it("gives a quick look at something that changes an end that is far away", () => {
    const news = new RunNews();
    let turns = 0;
    while (
      news.observe(["shell:date"], [result(`${turns}`)], 5, manager(), "r").repeatCount < 4 &&
      turns < 1_000
    )
      turns += 1;
    expect(turns).toBe(300);
  });

  it("sees a new picture beside the same words, and takes the runtime's own answer to a repeat for no news", () => {
    const news = new RunNews();
    const shot = (data: string) =>
      result("clicked", { media: [{ type: "image", mimeType: "image/png", data }] });
    for (const data of ["a", "b", "c", "d", "e", "f"])
      expect(news.observe(["click:{}"], [shot(data)], 5, manager(), "r").repeatCount).toBe(1);
    const told = (at: number) =>
      result(`Asked ${at} times`, { metadata: { repeatSuppressed: true } });
    for (const at of [2, 3, 4]) news.observe(["shell:x"], [told(at)], 5, manager(), "r");
    expect(news.observe(["shell:x"], [told(5)], 5, manager(), "r").repeatCount).toBe(4);
  });

  it("gives the fresh starts back for something new only, and never for the same quick call", () => {
    const news = new RunNews();
    const used = (call: string, given: ToolResult, tookMs = 5) => {
      const own = manager();
      news.observe([call], [given], tookMs, own, "r");
      return (own as unknown as { freshStarts: Map<string, number> }).freshStarts.get("r");
    };
    expect(used("shell:a", result("1"))).toBeUndefined();
    expect(used("shell:b", result("2"))).toBeUndefined();
    expect(used("shell:a", result("1"))).toBe(2); // done before with the same outcome
    news.startAfresh();
    expect(used("shell:b", result("2"))).toBe(2); // also after a fresh start
    expect(used("shell:b", result("3"))).toBe(2);
    expect(used("shell:b", result("4"), 30_000)).toBe(2);
    news.startAfresh();
    expect(used("shell:b", result("5"))).toBe(2); // the same call goes on after it
    expect(used("shell:d", result("6"))).toBeUndefined();
    expect(used("shell:c", result(null, { ok: false, error: "No" }))).toBe(2);
  });
});
