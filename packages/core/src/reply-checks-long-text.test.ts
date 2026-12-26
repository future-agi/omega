import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { agentAnswerRequestsUserInput } from "./agent-task-refusal.js";
import { claimedFileReferences } from "./completion-claimed-files.js";
import { parseContractVerificationVerdict } from "./contract-verifier.js";
import { nodeForgeEntrySymbol } from "./forge-sandbox-runtime.js";
import { generateDocSpec } from "./harness-os/deliverables/doc/spec.js";
import { generateResearchSpec } from "./harness-os/deliverables/research/spec.js";
import { markdownListParser, numberedListParser } from "./output-parsers.js";
import {
  createModelPreWriteAuthorizer,
  createPolicyCompletenessVerifier,
} from "./pre-write-verify.js";
import { extractCitations } from "./research-grounding.js";
import { detectEvalShim } from "./runtime-tool-forge.js";
import { normalizedSocietyDebateAnswer } from "./society-debate.js";
import { referencesGraderPath } from "./spec-grounded-verify.js";
import { structuredPartialStream } from "./structured-output-partial.js";
import { runCreatorLint } from "./tool-forge-loop.js";
import { createToolRepetitionTracker } from "./tool-repetition.js";
import type { ModelProvider } from "./types.js";

const LS = "\u2028";

/** The best of three times for one text; one run is enough when it is already slow. */
async function bestTime(run: (text: string) => unknown, text: string): Promise<number> {
  let best = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 3 && (round === 0 || best < 500); round += 1) {
    const start = performance.now();
    await run(text);
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

/** Eight times the text may take about eight times as long. The bound leaves room for a busy machine. */
async function expectGrowsWithLength(
  run: (text: string) => unknown,
  make: (repeats: number) => string,
  repeats: number,
): Promise<void> {
  const small = await bestTime(run, make(repeats / 2));
  const large = await bestTime(run, make(repeats * 4));
  expect(large).toBeLessThan(small * 24 + 150);
}

function answering(content: string): ModelProvider {
  return { id: "stub", supports: ["text"], generate: async () => ({ content }) };
}

/** The pre-write check with `reply` as the model's answer to it. */
function preWrite(reply: string) {
  const tool = {
    name: "cancel_booking",
    description: "Cancel a booking",
    inputSchema: { type: "object" },
    mutating: true,
  };
  const input = { toolName: tool.name, toolCallId: "c1", arguments: { id: 1 }, tool, messages: [] };
  const authorizer = createModelPreWriteAuthorizer({ provider: answering(reply) });
  return authorizer.authorize(input as unknown as Parameters<typeof authorizer.authorize>[0]);
}

/** The completeness check of `claimedSolution`, with `reply` as the model's answer to it. */
async function completeness(claimedSolution: string, reply: string) {
  let asked = 0;
  const provider: ModelProvider = {
    ...answering(reply),
    generate: async () => {
      asked += 1;
      return { content: reply };
    },
  };
  const outcome = await createPolicyCompletenessVerifier({
    provider,
    systemInstructions: "Cancel every booking the user names.",
  }).verify({
    task: "Cancel bookings 12 and 13.",
    claimedSolution,
    toolCalls: [{ name: "cancel_booking", readOnly: false, mutating: true, ok: true }],
  });
  return { asked, accept: outcome.accept, refutation: outcome.refutation };
}

async function partials(text: string, chunk = text.length): Promise<unknown[]> {
  const seen: unknown[] = [];
  const read = structuredPartialStream((partial) => {
    seen.push(partial.value);
  }, undefined);
  for (let at = 0; at < text.length; at += chunk) {
    await read(
      { kind: "model.stream.delta", content: text.slice(at, at + chunk) },
      { runId: "reply", turn: 0, streaming: true },
    );
  }
  return seen;
}

const between = (head: string, unit: string, tail: string) => (repeats: number) =>
  head + unit.repeat(repeats) + tail;

describe("reading a long model reply takes time in proportion to its length", () => {
  const readers: readonly [string, (text: string) => unknown, (repeats: number) => string][] = [
    [
      "a question after blank lines",
      agentAnswerRequestsUserInput,
      between("Done.", "\n ", "Which one?"),
    ],
    [
      "question marks inside a reply",
      agentAnswerRequestsUserInput,
      between("Which one", "?", " a?"),
    ],
    ["a closing mark inside a reply", agentAnswerRequestsUserInput, between("a", "_", "b?")],
    [
      "plus signs in a word",
      (text) => claimedFileReferences(text, ["output"]),
      between("", "a+", "b output/x.md"),
    ],
    [
      "full stops in a path",
      (text) => claimedFileReferences(text, ["output"]),
      between("output/", ".", "x"),
    ],
    [
      "blank lines after a failed verdict",
      parseContractVerificationVerdict,
      between("CONTRACT_VERDICT: FAIL", "\n", "x"),
    ],
    [
      "spaces in a counterexample",
      parseContractVerificationVerdict,
      between("CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE:", " ", `a${LS}b`),
    ],
    ["spaces after `function`", nodeForgeEntrySymbol, between("function ", " ", "x")],
    ["spaces in a numbered line", numberedListParser().parse, between("1. ", " ", `${LS}x`)],
    ["spaces in a bullet line", markdownListParser().parse, between("- ", " ", `${LS}x`)],
    ["spaces in a pre-write verdict", preWrite, between("BLOCK:", " ", `a${LS}b`)],
    ["spaces in a pre-write reply", preWrite, between("x", " ", "y")],
    [
      "spaces in a completeness verdict",
      (text) => completeness("I cancelled booking 12.", text),
      between("REFUTE:", " ", `a${LS}b`),
    ],
    [
      "spaces in a completeness reply",
      (text) => completeness("I cancelled booking 12.", text),
      between("x", " ", "y"),
    ],
    ["comments in tool code", detectEvalShim, between("", "/* ", "x")],
    ["template quotes in tool code", detectEvalShim, between("", "`\\", "x")],
    ["single quotes in tool code", detectEvalShim, between("", "'\\", "x")],
    ["double quotes in tool code", detectEvalShim, between("", '"\\', "x")],
    ["quotes in a debate answer", normalizedSocietyDebateAnswer, between("", "\u201c", "x")],
    ["a long word in a path", referencesGraderPath, between("", "a", "_test.pyx")],
    [
      "parameters in tool code",
      (text) => runCreatorLint({ code: text }, {}),
      between("", "function a(", "x"),
    ],
    ["brackets in tool code", (text) => runCreatorLint({ code: text }, {}), between("", "(", "x")],
    [
      "a long word in tool code",
      (text) => runCreatorLint({ code: text }, {}),
      between("", "a", " x"),
    ],
    ["spaces between two values", partials, between('{"a":1', " ", ',"b":2}')],
    ["spaces before a value", partials, between('{"a":', " ", '1,"b":2}')],
  ];
  for (const [name, run, make] of readers) {
    it(name, () => expectGrowsWithLength(run, make, 12_288), 60_000);
  }

  it("spaces in an open code fence", async () => {
    const make = between("head ```json", " ", "tail");
    for (const generate of [generateDocSpec, generateResearchSpec]) {
      const run = (text: string) =>
        generate(answering(text), { prompt: "x" }).then(
          () => undefined,
          () => undefined,
        );
      await expectGrowsWithLength(run, make, 40_960);
    }
  }, 60_000);

  it("brackets in a tool argument", async () => {
    const run = (text: string) =>
      createToolRepetitionTracker().record({
        call: {
          id: "c1",
          name: "web_search",
          arguments: { notes: Array.from({ length: 32 }, () => text) },
        },
        result: { id: "c1", name: "web_search", ok: true, content: { results: [] } },
      });
    await expectGrowsWithLength(run, between("head ", "(a", " .omega-artifacts/b"), 2_040);
  }, 60_000);
});

describe("what the readers say about a reply", () => {
  it("does not take a closing offer for a question, on its own line or wrapped", async () => {
    for (const reply of [
      "I cancelled booking 12\n\nIs there anything else you need?",
      "What I did:\n- cancelled booking 12\n- refunded 20 dollars\n\nIs there anything else you need?",
      "Done. Is there\nanything else you need?",
    ]) {
      expect(agentAnswerRequestsUserInput(reply)).toBe(false);
      expect(await completeness(reply, "REFUTE: booking 13 is still open")).toEqual({
        asked: 1,
        accept: false,
        refutation: "booking 13 is still open",
      });
    }
    expect(agentAnswerRequestsUserInput("Done,\rIs there anything else you need?")).toBe(true);
  });

  it("reads the verdict and the counterexample of a contract check", () => {
    const read = (text: string) => {
      const { verdict, counterexamples } = parseContractVerificationVerdict(text);
      return [verdict, ...counterexamples];
    };
    const failed = "CONTRACT_VERDICT: FAIL\n";
    expect(read(`${failed}FLAW:\nout.txt is missing`)).toEqual(["fail", "out.txt is missing"]);
    expect(read(`${failed}FLAW:\nsum(2, 2) returned: 5, expected 4`)).toEqual([
      "fail",
      "sum(2, 2) returned: 5, expected 4",
    ]);
    expect(read(`${failed}FLAW:\nhttp://localhost:3000 gives 500`)).toEqual([
      "fail",
      "http://localhost:3000 gives 500",
    ]);
    expect(read(`${failed}COUNTEREXAMPLE:\nI could not find any`)).toEqual(["abstain"]);
    expect(read("CONTRACT_VERDICT: PASSED")).toEqual(["abstain"]);
    expect(read("\u0130 CONTRACT_VERDICT: FAIL\nFLAW: x")).toEqual(["fail", "x"]);
    const detail = `${failed}COUNTEREXAMPLE: out.txt is missing`;
    expect(read(`CONTRACT_VERDICT: PASSABLE after a fix.\n${detail}`)).toEqual([
      "fail",
      "out.txt is missing",
    ]);
    expect(read(`Now the CONTRACT_VERDICT line.\n${detail}`)).toEqual([
      "fail",
      "out.txt is missing",
    ]);
    expect(read("The CONTRACT_VERDICT follows.\nCONTRACT_VERDICT: PASS")).toEqual(["pass"]);
  });

  it("names the function a forged tool starts", () => {
    expect(nodeForgeEntrySymbol("const run = (input) => functionTable(input.name);")).toBe("run");
    expect(nodeForgeEntrySymbol("function* ids() { yield 1; }\nconst run = (input) => 1;")).toBe(
      "run",
    );
    expect(
      nodeForgeEntrySymbol(
        "function helper(x) { return x; }\nfunction *tool(input) { yield helper(input); }",
      ),
    ).toBe("tool");
  });

  it("does not take the end of an absolute Windows path for a claimed file", () => {
    expect(claimedFileReferences("Copy it to C:\\work\\output/report.md.", ["output"])).toEqual([]);
    expect(claimedFileReferences("Ask @team+output/report.md about it.", ["output"])).toEqual([
      "output/report.md",
    ]);
    expect(claimedFileReferences("I wrote output/report.md...", ["output"])).toEqual([
      "output/report.md",
    ]);
  });

  it("keeps the reason of a refused write", async () => {
    expect(await preWrite("BLOCK: a\rb")).toMatchObject({ allowed: false, reason: "a\rb" });
    expect(await preWrite("I checked it.\n\n * `BLOCK: no consent** ` \n```")).toMatchObject({
      allowed: false,
      reason: "no consent",
    });
    expect(await preWrite("BLOCK\r:\rno consent")).toMatchObject({
      allowed: false,
      reason: "no consent",
    });
    expect(await completeness("I cancelled booking 12.", "REFUTE: a\rb")).toMatchObject({
      accept: false,
      refutation: "a\rb",
    });
  });

  it("reads quoted text that ends in an escaped backslash and a line end", () => {
    const shim =
      "function run(input) { const a = `C:\\\\\n`; const b = eval(input.code); return b; const c = `z`; }";
    const help = "function help(input) { return [input, `first \\\\\n second eval(x) `]; }";
    expect(detectEvalShim(shim)).not.toBeNull();
    expect(detectEvalShim(help)).toBeNull();
  });

  it("takes the claim of a short sentence from that sentence", () => {
    const pad =
      "The study covers a long period and was repeated in many places with the same method over the years. ".repeat(
        5,
      );
    const claims = (text: string) => extractCitations(pad + text).map((item) => item.claim);
    expect(
      claims(
        "Prices rose by 12 percent in the capital. Wages fell (https://example.com/wages). Exports doubled to 40 million in one year. Rents rose (https://example.com/rents).",
      ),
    ).toEqual(["Wages fell", "Rents rose"]);
    expect(
      claims("Rents in the city fell by 3 percent in 2024. By a lot. https://example.com/rents"),
    ).toEqual(["Rents in the city fell by 3 percent in 2024. By a lot."]);
    expect(
      claims(
        "Prices rose in 2024 (https://example.com/a). Wages fell by 3 percent (https://example.com/b).",
      ),
    ).toEqual(["Prices rose in 2024", "Wages fell by 3 percent"]);
  });

  it("shows every row of a streamed list, and an object as soon as it is complete", async () => {
    const rows = Array.from({ length: 1_500 }, (_, index) => index);
    const seen = await partials(JSON.stringify(rows));
    expect(seen).toHaveLength(1_500);
    expect(seen.at(-1)).toEqual(rows);
    expect(await partials('{"k": {}', 3)).toEqual([{ k: {} }]);
    expect(await partials('{"user": {"name": "x"}}')).toEqual([{ user: { name: "x" } }]);
    expect(await partials('{"a": 1  ,  "b": 2 \n }')).toEqual([{ a: 1 }, { a: 1, b: 2 }]);
  });

  it("finds a saved artifact after a wide or no-break space", () => {
    /** The repeated resource the tracker reports after three calls that name it. */
    const repeated = (note: string) => {
      const tracker = createToolRepetitionTracker();
      const decisions = ["web_search", "web_fetch", "web_search"].map((name, index) =>
        tracker.record({
          call: { id: `c${index}`, name, arguments: { note, index } },
          result: { id: `c${index}`, name, ok: true, content: { text: `page ${index}` } },
        }),
      );
      return decisions
        .flatMap((decision) => decision.notices)
        .filter((notice) => notice.kind === "cross_tool_resource_repetition")
        .map((notice) => notice.signatureHash);
    };
    const found = repeated("see .omega-artifacts/b");
    expect(found).toHaveLength(1);
    for (const space of ["\u3000", "\u00a0", "\ufeff", "\v"]) {
      expect(repeated(`see${space}.omega-artifacts/b`)).toEqual(found);
    }
    expect(repeated("see:.omega-artifacts/b")).toEqual([]);
    // Several paths in one text: each one counts, except behind a comma, and a bare folder is none.
    const other = repeated("see .omega-artifacts/c");
    expect(other).toHaveLength(1);
    expect(repeated("see .omega-artifacts/b and .omega-artifacts/c")).toEqual([...found, ...other]);
    expect(repeated("see .omega-artifacts/b,.omega-artifacts/c")).toEqual(found);
    expect(repeated("a.omega-artifacts/ .omega-artifacts/c")).toEqual(other);
  });
});
