import { describe, it, expect, vi } from "vitest";
import {
  buildUnderstandingPrompt,
  parseUnderstanding,
  runUnderstanding,
  OMEGA_UNDERSTAND_FIRST_PROTOCOL,
  OMEGA_UNDERSTAND_PROBE_CMD,
  type UnderstandMessage,
} from "./understand-first.js";

const SAMPLE_JSON = JSON.stringify({
  requirements: ["Sum the numbers in input.csv", "Write the total to result.txt"],
  ambiguities: ["'numbers' could be column 2 only, or every numeric cell — column 2 is most likely TESTED"],
  howVerified: ["grader recomputes the sum from input.csv and compares result.txt byte-for-byte"],
  edgeCases: ["empty file", "decimal commas (1,5 vs 1.5)", "a trailing blank line"],
});

describe("parseUnderstanding — JSON path", () => {
  it("extracts all four fields from a model JSON object", () => {
    const u = parseUnderstanding(SAMPLE_JSON);
    expect(u.requirements).toEqual(["Sum the numbers in input.csv", "Write the total to result.txt"]);
    expect(u.ambiguities).toHaveLength(1);
    expect(u.howVerified[0]).toContain("recomputes the sum");
    expect(u.edgeCases).toContain("empty file");
    expect(u.raw).toContain("input.csv");
  });

  it("ignores prose/code-fence around the JSON object", () => {
    const wrapped = "Here is my understanding:\n```json\n" + SAMPLE_JSON + "\n```\nDone.";
    const u = parseUnderstanding(wrapped);
    expect(u.requirements).toHaveLength(2);
    expect(u.edgeCases.length).toBeGreaterThan(0);
  });

  it("accepts key synonyms and object-shaped items", () => {
    const alt = JSON.stringify({
      requirement: ["do X"],
      ambiguity: [{ word: "fast", reading: "p95 < 100ms" }],
      how_verified: ["benchmark harness"],
      edge_cases: ["cold start"],
    });
    const u = parseUnderstanding(alt);
    expect(u.requirements).toEqual(["do X"]);
    expect(u.ambiguities[0]).toContain("p95 < 100ms");
    expect(u.howVerified).toEqual(["benchmark harness"]);
    expect(u.edgeCases).toEqual(["cold start"]);
  });
});

describe("parseUnderstanding — tolerant fallback", () => {
  it("falls back to a section/bullet parse when there is no JSON", () => {
    const text = [
      "1. REQUIREMENTS",
      "- parse the log file",
      "- emit a summary",
      "2. AMBIGUITIES",
      "* 'recent' is undefined — assume last 24h",
      "3. HOW IT WILL BE VERIFIED",
      "- diff against the reference summary",
      "4. EDGE CASES",
      "- empty log",
      "- multi-line entries",
    ].join("\n");
    const u = parseUnderstanding(text);
    expect(u.requirements).toEqual(["parse the log file", "emit a summary"]);
    expect(u.ambiguities[0]).toContain("last 24h");
    expect(u.howVerified).toEqual(["diff against the reference summary"]);
    expect(u.edgeCases).toEqual(["empty log", "multi-line entries"]);
  });

  it("skips unrecognized sections instead of misfiling them into the previous bucket", () => {
    const text = [
      "1. REQUIREMENTS",
      "- build the parser",
      "4. EDGE CASES",
      "- empty input",
      "5. ASSUMPTIONS TO TEST",
      "- the file is UTF-8",
      "6. OPEN QUESTIONS",
      "- is streaming required?",
    ].join("\n");
    const u = parseUnderstanding(text);
    expect(u.requirements).toEqual(["build the parser"]);
    expect(u.edgeCases).toEqual(["empty input"]); // the ASSUMPTIONS bullet must NOT leak in here
    expect(u.ambiguities).toEqual([]);
    expect(u.howVerified).toEqual([]);
  });

  it("never throws on malformed JSON and degrades to empty arrays", () => {
    const u = parseUnderstanding("{ this is : not valid json ]");
    expect(u.requirements).toEqual([]);
    expect(u.ambiguities).toEqual([]);
    expect(u.howVerified).toEqual([]);
    expect(u.edgeCases).toEqual([]);
    expect(u.raw).toContain("not valid json");
  });

  it("never throws on empty input", () => {
    const u = parseUnderstanding("");
    expect(u.requirements).toEqual([]);
    expect(u.raw).toBe("");
  });
});

describe("buildUnderstandingPrompt — meta-doubt toggle", () => {
  const instruction = "Compute the median latency from spans.json";

  it("includes the meta-doubt instruction when metaDoubt=true", () => {
    const msgs = buildUnderstandingPrompt(instruction, { metaDoubt: true });
    const user = msgs.find((m) => m.role === "user")!.content;
    expect(user).toContain("SUSPECT");
    expect(user).toContain("ADOPT THE ALTERNATIVE");
    expect(user).toContain(instruction);
  });

  it("omits the meta-doubt instruction when metaDoubt=false", () => {
    const msgs = buildUnderstandingPrompt(instruction, { metaDoubt: false });
    const user = msgs.find((m) => m.role === "user")!.content;
    expect(user).not.toContain("SUSPECT");
    expect(user).not.toContain("ADOPT THE ALTERNATIVE");
    // base structure is still present
    expect(user).toContain("REQUIREMENTS");
    expect(user).toContain("EDGE CASES");
  });

  it("defaults to meta-doubt ON", () => {
    const user = buildUnderstandingPrompt(instruction).find((m) => m.role === "user")!.content;
    expect(user).toContain("SUSPECT");
  });

  it("includes the observed environment when provided", () => {
    const user = buildUnderstandingPrompt(instruction, { observed: "spans.json uses ; as separator" }).find(
      (m) => m.role === "user",
    )!.content;
    expect(user).toContain("OBSERVED ENVIRONMENT");
    expect(user).toContain("; as separator");
  });

  it("emits a system + user message pair", () => {
    const msgs = buildUnderstandingPrompt(instruction);
    expect(msgs.map((m) => m.role)).toEqual(["system", "user"]);
  });
});

describe("runUnderstanding — injected model + probe", () => {
  it("calls generate with the built messages and returns the parsed structure", async () => {
    const generate = vi.fn(async (_messages: readonly UnderstandMessage[]) => SAMPLE_JSON);
    const u = await runUnderstanding({ generate, instruction: "sum input.csv" });
    expect(generate).toHaveBeenCalledOnce();
    const passed = generate.mock.calls[0]![0];
    expect(passed.some((m) => m.role === "user" && m.content.includes("sum input.csv"))).toBe(true);
    expect(u.requirements).toHaveLength(2);
    expect(u.edgeCases).toContain("empty file");
  });

  it("runs the probe (read-only) and grounds the prompt in the observed environment", async () => {
    const probe = vi.fn(async (_cmd: string) => "found input.csv with ; separators");
    let seen = "";
    const generate = vi.fn(async (messages: readonly UnderstandMessage[]) => {
      seen = messages.find((m) => m.role === "user")!.content;
      return SAMPLE_JSON;
    });
    await runUnderstanding({ generate, probe, instruction: "sum input.csv" });
    expect(probe).toHaveBeenCalledWith(OMEGA_UNDERSTAND_PROBE_CMD);
    expect(seen).toContain("OBSERVED ENVIRONMENT");
    expect(seen).toContain("; separators");
  });

  it("is fail-soft: a throwing probe degrades to no observed-env, not a crash", async () => {
    const probe = vi.fn(async () => {
      throw new Error("sandbox unavailable");
    });
    let seen = "";
    const generate = vi.fn(async (messages: readonly UnderstandMessage[]) => {
      seen = messages.find((m) => m.role === "user")!.content;
      return SAMPLE_JSON;
    });
    const u = await runUnderstanding({ generate, probe, instruction: "do the thing" });
    expect(seen).not.toContain("OBSERVED ENVIRONMENT");
    expect(u.requirements).toHaveLength(2);
  });

  it("threads metaDoubt=false through to the prompt", async () => {
    let seen = "";
    const generate = vi.fn(async (messages: readonly UnderstandMessage[]) => {
      seen = messages.find((m) => m.role === "user")!.content;
      return SAMPLE_JSON;
    });
    await runUnderstanding({ generate, instruction: "x", metaDoubt: false });
    expect(seen).not.toContain("SUSPECT");
  });
});

describe("protocol const", () => {
  it("is stable and versioned", () => {
    expect(OMEGA_UNDERSTAND_FIRST_PROTOCOL).toBe("omega-understand-first/v0");
  });
});
