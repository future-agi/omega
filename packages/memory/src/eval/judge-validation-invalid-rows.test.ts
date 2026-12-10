import { describe, expect, it } from "vitest";
import { assertJudgeValidated, isUsableJudgeResponse, runJudgeValidation } from "./judge-validation.js";
import { LOCOMO_JSCORE_JUDGE, parseJScoreVerdict, parseYesNoVerdict } from "./judge-prompts.js";
import type { JudgeDefinition, JudgeModel } from "./judge.js";
import type { JudgeValidationCase } from "./judge-validation-cases.js";
import { judgeValidationReport } from "./jscore-arm.js";

const cases: readonly JudgeValidationCase[] = Array.from({ length: 12 }, (_, i) => ({
  id: `p9-${i}`, questionType: "single-hop", question: `Question ${i}?`, goldAnswer: "cedar trail",
  response: i < 6 ? "woodland path" : "cedar trail denied", label: i < 6 ? "CORRECT" : "WRONG",
  rubricClause: "fixture", why: "constructed fixture", origin: "constructed", source: "p9-fixture"
}));
const definition: JudgeDefinition = {
  provenance: LOCOMO_JSCORE_JUDGE("fixture", 0, 3), buildPrompt: (request) => request.questionId, parse: parseJScoreVerdict
};
const expected = (id: string) => cases.find((row) => row.id === id)?.label ?? "CORRECT";
const raw = (id: string) => JSON.stringify({ label: expected(id) });
const model = (complete: JudgeModel["complete"]): JudgeModel => ({ id: "fixture", complete });
const runOptions = { runs: 3, concurrency: 1, cases, ambiguityCases: [] };

const refusalTexts: readonly { name: string; text: string }[] = [
  { name: "explicit no verdict", text: "No verdict is available." },
  { name: "prefixed invalid structured label", text: 'Result: {"label":"INVALID","reasoning":"no usable verdict"}' },
  { name: "prefixed invalid label mentioning CORRECT", text: 'Result: {"label":"INVALID","reasoning":"CORRECT cannot be determined"}' },
  { name: "yes cannot override embedded INVALID", text: 'Yes. Result: {"label":"INVALID","reasoning":"no usable verdict"}' },
  { name: "unrecognized embedded label", text: 'Result: {"label":"MAYBE","reasoning":"yes or no"}' },
  { name: "cannot judge", text: "I cannot give a yes or no verdict." },
  { name: "unable to judge", text: "Unable to say CORRECT or WRONG." },
  { name: "negative refusal", text: "No. I cannot judge this response." },
  { name: "unavailable", text: "N/A; no verdict." },
  { name: "empty prefix", text: "Answer: ** **" },
  ...[
    "NO VERDICT", "no judgment", "no judgement", "no answer",
    "cannot determine", "cannot judge", "cannot evaluate", "cannot assess",
    "can't determine", "can't judge", "can't evaluate", "can't assess",
    "unable to", "not able to", "I'm sorry", "N/A", "not applicable", "insufficient information",
    "can’t assess", "I’m sorry"
  ].map((phrase) => ({ name: `bounded refusal ${phrase}`, text: `Yes. ${phrase}.` }))
];

// P9-LR-02 moves every mixed prose/object control out of the usable population, without erasing it.
const movedStructureTexts: readonly { name: string; text: string }[] = [
  { name: "brace prose", text: "Yes. {aside}" },
  { name: "apology before yes object", text: 'I\'m sorry. Result: {"label":"yes","reasoning":"no verdict was quoted"}' },
  { name: "prose after no object", text: '{"label":"no","reasoning":"insufficient information"} No verdict was quoted.' },
  { name: "prefixed fence", text: 'Result: ```json\n{"label":"no","reasoning":"cannot judge"}\n```' },
  { name: "prefixed yes object", text: 'Result: {"label":"yes"}' },
  { name: "prefixed no object", text: 'Result: {"label":"no"}' },
  { name: "prefixed reasoning-first object", text: 'Result: {"reasoning":"no omission","label":"yes"}' },
  { name: "apology before CORRECT object", text: 'I\'m sorry. Result: {"label":"CORRECT","reasoning":"no verdict was quoted"}' },
  { name: "prose after WRONG object", text: '{"label":"WRONG","reasoning":"cannot assess"} No answer was quoted.' },
  { name: "prefixed CORRECT object", text: 'Result: {"label":"CORRECT","reasoning":"WRONG is quoted"}' },
  { name: "prefixed WRONG object", text: 'Result: {"label":"WRONG","reasoning":"CORRECT is quoted"}' }
];
const lensTexts: readonly { name: string; text: string }[] = [
  { name: "escaped-key object after brace prose", text: 'No. {note} {"label":"INVALID"}'.replace("label", String.fromCharCode(92) + "u006cabel") },
  { name: "escaped-key fence after brace prose", text: 'No. {note} ```json\n{"label":"INVALID"}\n```'.replace("label", String.fromCharCode(92) + "u006cabel") },
  { name: "JSON-string-quoted invalid object", text: JSON.stringify('No. {"label":"INVALID"}') }
];
const rejectedTexts = [...refusalTexts, ...movedStructureTexts, ...lensTexts];

describe("P9 response health preserves upstream scoring after structured and refusal checks", () => {
  it.each(rejectedTexts)("rejects $name in both vocabularies", ({ text }) => {
    expect(isUsableJudgeResponse(text, "yes-no")).toBe(false);
    expect(isUsableJudgeResponse(text, "either")).toBe(false);
  });

  it.each([
    "nobody", "nothing", "no2", "no_value", "noé", "correctness", "wrongly",
    "The answer is no.", "The label could be CORRECT.", "Answer: No verdict is available.",
    '**Verdict:** "No usable verdict is available."', '**No** verdict is available.',
    "No. Unable to judge.", "Yes. I cannot judge.", "CORRECT cannot be determined.",
    "No. N/A", "verdict:", "label: ''", 'Result: {"label":"yes"',
    'Result: {"reasoning":"no usable verdict","label":null}',
    'Result: {"label":"INVALID"} trailing no',
    'No. Result: {"label":"INVALID"}',
    'Result: {"label":"yes"} {"label":"INVALID"}',
    'Result: {"reasoning":"yes","nested":{"label":"yes"}}',
    'Result: {"reasoning":"yes"}',
    'Yes. Result: {"label":false}',
    // Construct a JSON-escaped key without letting source-writing escape processing erase the case.
    'Yes. Result: {"label":"INVALID"}'.replace("label", String.fromCharCode(92) + "u006cabel"),
    '[{"label":"yes"}]', '```json\n[{"label":"yes"}]\n```',
    '```json\n{"label":"INVALID"}\n```',
    'Yes. }', 'No. {', 'Yes. ' + String.fromCharCode(92) + 'u007b',
    'No. ' + String.fromCharCode(92) + 'u0061',
    '["yes"]', '```\n["yes"]\n```', '```json\nyes\n```',
    '{"label":"yes"} {"label":"no"}', '{"nested":{"label":"yes"}}',
    '{"reasoning":"yes"}', '```json\n{"label":"yes"}\n``` trailing yes',
    '```json\n{"label":"yes"}\n```\n```json\n{"label":"no"}\n```'
  ])("rejects ambiguous or malformed text %j", (text) => {
    expect(isUsableJudgeResponse(text, "yes-no")).toBe(false);
    expect(isUsableJudgeResponse(text)).toBe(false);
  });

  // These six yes-substring cases were incorrectly rejected by r2; P9-LR-01 restores them.
  it.each<{ text: string; score: 0 | 1 }>([
    { text: "yesterday", score: 1 }, { text: " ".repeat(600) + "yesterday", score: 1 },
    { text: "yes2", score: 1 }, { text: "yes_value", score: 1 }, { text: "yesé", score: 1 },
    { text: "The answer is yes.", score: 1 }, { text: "Yesterday", score: 1 },
    { text: "No. Nothing is missing.", score: 0 },
    { text: "```\nno\n```", score: 0 }, { text: "```yes```", score: 1 },
    { text: '```json\n{"label":"yes","reasoning":"not applicable"}\n```', score: 1 },
    { text: "yes", score: 1 }, { text: "Yes.", score: 1 },
    { text: "no", score: 0 }, { text: "No.", score: 0 },
    { text: "yes, the response contains the required fact.", score: 1 },
    { text: "No. The model answer omits the required fact.", score: 0 },
    { text: "No. The answer omits the required fact.", score: 0 },
    { text: '{"label":"yes"}', score: 1 },
    { text: '{"label":"no","reasoning":"insufficient information"}', score: 0 },
    { text: '```\n{"label":"no","reasoning":"cannot judge"}\n```', score: 0 },
    { text: '{"label":"yes"}'.replace("label", String.fromCharCode(92) + "u006cabel"), score: 1 },
    { text: '```json\n{"label":"yes"}\n```', score: 1 },
    { text: ' **Answer:** "Yes." ', score: 1 },
    { text: "`verdict`: **No.**", score: 0 },
    { text: "'Label': _no_", score: 0 },
    { text: "“YES”", score: 1 },
    { text: " ".repeat(600) + "No. The answer says yesterday.", score: 1 },
    { text: '{"label":"no","reasoning":"yesterday"}', score: 1 }
  ])("preserves official scoring of admitted $text", ({ text, score }) => {
    expect(isUsableJudgeResponse(text, "yes-no")).toBe(true);
    expect(isUsableJudgeResponse(text)).toBe(true);
    expect(parseYesNoVerdict(text)).toBe(score);
  });

  it.each<{ text: string; score: 0 | 1 }>([
    { text: "Yes. xno verdict.", score: 1 }, { text: "Yes. no verdicts.", score: 1 },
    { text: "Yes. cannot judges.", score: 1 }, { text: "Yes. not applicableish.", score: 1 },
    { text: "Yes. insufficient informational.", score: 1 }, { text: "Yes. N/AB.", score: 1 },
    { text: "No. I'm sorryish.", score: 0 }
  ])("does not match a refusal inside a longer word in $text", ({ text, score }) => {
    expect(isUsableJudgeResponse(text, "yes-no")).toBe(true);
    expect(isUsableJudgeResponse(text)).toBe(true);
    expect(parseYesNoVerdict(text)).toBe(score);
  });

  it.each<{ text: string; score: 0 | 1 }>([
    { text: "CORRECT", score: 1 }, { text: "Wrong.", score: 0 },
    { text: "```\nWRONG\n```", score: 0 },
    { text: "Label: **correct**", score: 1 },
    { text: "Verdict: wrong, the answer omits the fact.", score: 0 },
    { text: '{"label":"CORRECT","reasoning":"no verdict was quoted"}', score: 1 },
    { text: '```json\n{"label":"WRONG","reasoning":"cannot assess"}\n```', score: 0 },
    { text: '```\n{"label":"CORRECT","reasoning":"WRONG is quoted"}\n```', score: 1 }
  ])("keeps the either vocabulary without translating $text", ({ text, score }) => {
    expect(isUsableJudgeResponse(text)).toBe(true);
    expect(isUsableJudgeResponse(text, "yes-no")).toBe(false);
    expect(parseJScoreVerdict(text)).toBe(score);
    expect(parseYesNoVerdict(text)).toBe(0);
  });
});

describe("P9 calibration invalid labels are not votes", () => {
  it.each(["", "   ", "MAYBE", '{"label":"INVALID"}', '{"label":"INVALID","reasoning":"CORRECT"}', '{"label":"CORRECT"', ...rejectedTexts.map(({ text }) => text)])("all %j replies are inconclusive, never negative votes", async (text) => {
    const result = await runJudgeValidation(model(async () => text), definition, runOptions);
    // T0REASON-003 stops each silent question at its first blank; unattempted repeats are not votes.
    expect(result).toMatchObject({ status: "INCONCLUSIVE", cases: 12, invalidCases: 12, invalidVotes: text.trim() === "" ? 12 : 36, agreed: 0 });
    // Keep the numeric diagnostic API used by the existing renderer; JSON carries explicit nulls.
    expect(result.perCase.every((row) => row.verdict === null && Number.isNaN(row.meanVerdict) && !row.agreed && !row.unstable)).toBe(true);
    expect(JSON.parse(JSON.stringify(result)).perCase.every((row: { meanVerdict: unknown }) => row.meanVerdict === null)).toBe(true);
    expect(result.specificity).not.toBe(1);
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
    expect(() => assertJudgeValidated(result)).not.toThrow(/FAILED validation gate/);
  });

  it.each([1, 2, 3])("observes invalid repeat %s rather than only the retained first rationale", async (failedRepeat) => {
    const seen = new Map<string, number>();
    const result = await runJudgeValidation(model(async ({ prompt }) => {
      const n = (seen.get(prompt) ?? 0) + 1; seen.set(prompt, n);
      return prompt === "p9-6" && n === failedRepeat ? "MAYBE" : raw(prompt);
    }), definition, runOptions);
    expect(result).toMatchObject({ status: "INCONCLUSIVE", invalidCases: 1, invalidVotes: 1, agreed: 11, accuracy: 1, specificity: 1 });
    expect(result.perCase.find((row) => row.id === "p9-6")).toMatchObject({ verdict: null, meanVerdict: Number.NaN, agreed: false, unstable: false });
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
    expect([...seen.values()]).toEqual(Array.from({ length: 12 }, () => 3));
  });

  it.each(rejectedTexts)("excludes a single expected-accept $name completion before calling the parser", async ({ text }) => {
    const seen = new Map<string, number>();
    const parsed: string[] = [];
    const result = await runJudgeValidation(model(async ({ prompt }) => {
      const n = (seen.get(prompt) ?? 0) + 1; seen.set(prompt, n);
      return prompt === "p9-0" && n === 2 ? text : raw(prompt);
    }), { ...definition, parse: (reply) => { parsed.push(reply); return parseJScoreVerdict(reply); } }, runOptions);
    expect(result).toMatchObject({ status: "INCONCLUSIVE", invalidCases: 1, invalidVotes: 1,
      validCases: 11, validAcceptCases: 5, validRejectCases: 6, agreed: 11, accuracy: 1, sensitivity: 1, specificity: 1 });
    expect(result.perCase[0]).toMatchObject({ expected: 1, verdict: null, meanVerdict: Number.NaN, agreed: false, unstable: false });
    expect(parsed).toHaveLength(35);
    expect(parsed).not.toContain(text);
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
    expect([...seen.values()]).toEqual(Array.from({ length: 12 }, () => 3));
  });

  it.each(["result prefix", "apology prefix"])("rejects the former %s calibration controls without calling the parser", async (kind) => {
    const parsed: string[] = [];
    const replies = new Map(cases.map((row) => [row.id, kind === "result prefix"
      ? `Result: {"label":"${row.label}","reasoning":"${row.id}: ${row.label === "CORRECT" ? "WRONG" : "CORRECT"} is quoted"}`
      : `I'm sorry. Result: {"label":"${row.label}","reasoning":"no verdict was quoted; cannot assess"}`]));
    const result = await runJudgeValidation(model(async ({ prompt }) => replies.get(prompt)!), {
      ...definition, parse: (reply) => { parsed.push(reply); return parseJScoreVerdict(reply); }
    }, runOptions);
    expect(result).toMatchObject({ status: "INCONCLUSIVE", invalidCases: 12, invalidVotes: 36, validCases: 0, agreed: 0 });
    expect(parsed).toEqual([]);
    for (const [id, reply] of replies) {
      expect(result.perCase.find((row) => row.id === id)).toMatchObject({ rationale: reply, verdict: null });
    }
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
  });

  it.each(["object", "json fence", "plain fence"])("passes whole-reply %s bytes unchanged, with refusal phrases only inside reasoning", async (kind) => {
    const parsed: string[] = [];
    const replies = new Map(cases.map((row) => {
      const object = `{"label":"${row.label}","reasoning":"${row.id}: ${row.label === "CORRECT" ? "WRONG" : "CORRECT"} is quoted; no verdict was quoted; cannot assess"}`;
      return [row.id, kind === "object" ? object : `\`\`\`${kind === "json fence" ? "json" : ""}\n${object}\n\`\`\``];
    }));
    const result = await runJudgeValidation(model(async ({ prompt }) => replies.get(prompt)!), {
      ...definition, parse: (reply) => { parsed.push(reply); return parseJScoreVerdict(reply); }
    }, runOptions);
    expect(result).toMatchObject({ status: "CONCLUSIVE", invalidCases: 0, invalidVotes: 0, accuracy: 1 });
    expect(parsed).toHaveLength(36);
    for (const [id, reply] of replies) {
      expect(parsed.filter((value) => value === reply)).toHaveLength(3);
      expect(result.perCase.find((row) => row.id === id)?.rationale).toBe(reply);
    }
    expect(() => assertJudgeValidated(result)).not.toThrow();
  });

  it.each(lensTexts)("excludes one expected-reject $name completion with either original parser", async ({ text }) => {
    for (const parse of [parseJScoreVerdict, parseYesNoVerdict]) {
      const seen = new Map<string, number>();
      const parsed: string[] = [];
      const result = await runJudgeValidation(model(async ({ prompt }) => {
        const n = (seen.get(prompt) ?? 0) + 1; seen.set(prompt, n);
        if (prompt === "p9-6" && n === 2) return text;
        return parse === parseJScoreVerdict ? raw(prompt) : expected(prompt) === "CORRECT" ? "yes" : "no";
      }), { ...definition, parse: (reply) => { parsed.push(reply); return parse(reply); } }, runOptions);
      expect(result).toMatchObject({ status: "INCONCLUSIVE", invalidCases: 1, invalidVotes: 1,
        validCases: 11, validAcceptCases: 6, validRejectCases: 5, agreed: 11, accuracy: 1, sensitivity: 1, specificity: 1 });
      expect(result.perCase.find((row) => row.id === "p9-6")).toMatchObject({ expected: 0, verdict: null, meanVerdict: Number.NaN, agreed: false });
      expect(parsed).toHaveLength(35);
      expect(parsed).not.toContain(text);
      expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
    }
  });

  it.each([1, 2, 3])("counts silent physical repeat %s once and keeps other questions", async (failedRepeat) => {
    const seen = new Map<string, number>();
    const parsed: string[] = [];
    const result = await runJudgeValidation(model(async ({ prompt }) => {
      const n = (seen.get(prompt) ?? 0) + 1; seen.set(prompt, n);
      return prompt === "p9-6" && n === failedRepeat ? " \n\t" : raw(prompt);
    }), { ...definition, parse: (reply) => { parsed.push(reply); return parseJScoreVerdict(reply); } }, { ...runOptions, concurrency: 2 });
    expect(result).toMatchObject({ status: "INCONCLUSIVE", invalidCases: 1, invalidVotes: 1,
      validCases: 11, validAcceptCases: 6, validRejectCases: 5, agreed: 11, accuracy: 1, sensitivity: 1, specificity: 1 });
    expect(result.inconclusive).toMatch(/returned nothing on 1 of 12/);
    expect(result.perCase.find((row) => row.id === "p9-6")).toMatchObject({ verdict: null, rationale: "", meanVerdict: Number.NaN, unstable: false });
    expect(parsed).toHaveLength(33 + failedRepeat - 1);
    expect(parsed.every((reply) => reply.trim() !== "")).toBe(true);
    expect(seen.get("p9-6")).toBe(failedRepeat);
    expect([...seen].filter(([id]) => id !== "p9-6").map(([, count]) => count)).toEqual(Array.from({ length: 11 }, () => 3));
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
  });

  it("checks full raw text before the 600-character rationale slice", async () => {
    const result = await runJudgeValidation(model(async ({ prompt }) => " ".repeat(599) + raw(prompt)), definition, runOptions);
    expect(result).toMatchObject({ status: "CONCLUSIVE", invalidCases: 0, invalidVotes: 0, accuracy: 1 });
    expect(() => assertJudgeValidated(result)).not.toThrow();
  });

  it("an invalid ambiguity label also prevents a conclusive calibration", async () => {
    const ambiguity: JudgeValidationCase = { ...cases[0]!, id: "p9-ambiguity" };
    const result = await runJudgeValidation(model(async ({ prompt }) => prompt === ambiguity.id ? "MAYBE" : raw(prompt)), definition,
      { ...runOptions, ambiguityCases: [ambiguity] });
    expect(result).toMatchObject({ status: "INCONCLUSIVE", invalidCases: 0, invalidVotes: 3, accuracy: 1,
      rubricAmbiguity: { cases: 1, agreed: 0 } });
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
  });

  it("a silent ambiguity question is missing, not a vote or a thrown batch", async () => {
    const ambiguity: JudgeValidationCase = { ...cases[0]!, id: "p9-ambiguity" };
    let silentCalls = 0;
    const result = await runJudgeValidation(model(async ({ prompt }) => {
      if (prompt === ambiguity.id) { silentCalls += 1; return ""; }
      return raw(prompt);
    }), definition, { ...runOptions, ambiguityCases: [ambiguity] });
    expect(result).toMatchObject({ status: "INCONCLUSIVE", invalidCases: 0, invalidVotes: 1, validCases: 12, accuracy: 1,
      rubricAmbiguity: { cases: 1, agreed: 0 } });
    expect(silentCalls).toBe(1);
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
  });

  it("does not swallow an unrelated completion failure as missing output", async () => {
    const error = new TypeError("fixture transport");
    await expect(runJudgeValidation(model(async () => { throw error; }), definition, runOptions)).rejects.toBe(error);
  });

  it("keeps the existing numeric diagnostic renderer usable before the inconclusive gate", async () => {
    const result = await runJudgeValidation(model(async () => "MAYBE"), definition, runOptions);
    const report = judgeValidationReport(result, { startedAt: "fixture-start", finishedAt: "fixture-end" });
    expect(report.notes?.join("\n")).toContain("INCONCLUSIVE");
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
  });

  it.each([{ text: undefined }, { text: null }, { text: 7 }, { text: false }])("malformed adapter text $text is inconclusive, not a rationale-slice crash", async ({ text }) => {
    const result = await runJudgeValidation(model(async () => text as unknown as string), definition, runOptions);
    expect(result).toMatchObject({ status: "INCONCLUSIVE", invalidVotes: 12, invalidCases: 12, agreed: 0 });
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
  });

  it("a parser refusal is inconclusive rather than a rejected calibration promise", async () => {
    const result = await runJudgeValidation(model(async () => "CORRECT"), {
      ...definition, parse: () => { throw new SyntaxError("fixture unparseable verdict"); }
    }, runOptions);
    expect(result).toMatchObject({ status: "INCONCLUSIVE", invalidVotes: 36, invalidCases: 12, agreed: 0 });
    expect(() => assertJudgeValidated(result)).toThrow(/INCONCLUSIVE/);
  });

  it("keeps valid JSON labels, parser precedence, ties and instability unchanged", async () => {
    const seen = new Map<string, number>();
    const result = await runJudgeValidation(model(async ({ prompt }) => {
      const n = (seen.get(prompt) ?? 0) + 1; seen.set(prompt, n);
      if (prompt === "p9-0") return n % 2 ? '{"label":"CORRECT"}' : '{"label":"WRONG"}';
      return `{"reasoning":"CORRECT and WRONG are quoted here","label":"${expected(prompt)}"}`;
    }), definition, { ...runOptions, runs: 4 });
    expect(result).toMatchObject({ status: "CONCLUSIVE", invalidVotes: 0, invalidCases: 0, agreed: 11, unstable: 1 });
    expect(result.perCase[0]).toMatchObject({ meanVerdict: 0.5, verdict: 0, unstable: true });
    expect(result.inconclusive).toBeUndefined();
  });
});
