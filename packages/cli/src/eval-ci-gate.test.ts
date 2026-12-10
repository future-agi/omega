import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { EvalSuiteResult } from "@omega/core";
import { describe, expect, it, onTestFinished } from "vitest";
import { OmegaCliUsageError } from "./cli-strict-flags.js";
import {
  escapeXml, evalCaseErrorMessage, evalCaseFailureMessage, evalCompareExitCode, evalErroredTurnLabel,
  evalSuiteExitCode, junitXml, writeJunitReport, type JunitReport
} from "./eval-ci-gate.js";
import { parseJunitXml } from "./junit-xml.test-helper.js";

type CaseResult = EvalSuiteResult["caseResults"][number];
type JudgeResult = CaseResult["judgeResults"][number];

function caseResult(id: string, overrides: Partial<CaseResult> = {}): CaseResult {
  const runId = `run-${id}`;
  const traceId = `trace-${id}`;
  return {
    id, input: `input-${id}`, passed: false, score: 0, runId, traceId,
    output: {
      id: runId, traceId, agentId: "test-agent", sessionId: `session-${id}`, content: "",
      messages: [], toolResults: [], learningItems: [], memoriesWritten: []
    },
    judgeSpecs: [], judgeResults: [], traceEvents: [], ...overrides
  };
}

function suite(...caseResults: CaseResult[]): EvalSuiteResult {
  const passedCases = caseResults.filter((entry) => entry.passed).length;
  return {
    id: "ci-suite", passed: passedCases === caseResults.length, passedCases, failedCases: caseResults.length - passedCases,
    score: caseResults.reduce((sum, entry) => sum + entry.score, 0) / caseResults.length, caseResults
  };
}

function judge(id: string, reason: string, overrides: Partial<JudgeResult> = {}): JudgeResult {
  return { id, reason, kind: "output.contains", passed: false, required: true, score: 0, weight: 1, ...overrides };
}

function onePassInTwo(first: CaseResult): CaseResult {
  return {
    ...first, score: 0.5,
    repeats: { runs: 2, passedRuns: 1, passRate: 0.5, meanScore: 0.5, stddevScore: 0.5, minScore: 0, maxScore: 1 },
    samples: [{ ...first, repeat: 1 }, caseResult(first.id, { passed: true, score: 1, repeat: 2 })]
  };
}

const passed = caseResult("pass", { passed: true, score: 1 });
const failed = caseResult("fail", { judgeResults: [judge("expected", "missing expected text")] });
const errored = caseResult("error", { error: "provider unavailable" });

it("escapes markup and attribute whitespace", () => {
  expect(escapeXml(`&<>"'\t\n\r`)).toBe("&amp;&lt;&gt;&quot;&apos;&#9;&#10;&#13;");
});

it("replaces XML-forbidden characters and preserves an astral character", () => {
  expect(escapeXml("a\u0001\uD800\uFFFE\u{1F680}z")).toBe("a\uFFFD\uFFFD\uFFFD\u{1F680}z");
});

it("round-trips JUnit names, properties, totals, outcomes and output through XML", () => {
  const name = `suite & < > " ' ]]>\n\r\t`;
  const property = `key & <> " ' ]]>`;
  const message = `line 1\nline 2 \t\r & <tag> " ' ]]>`;
  const report: JunitReport = {
    name,
    properties: { [property]: message, runB: "b-0" },
    cases: [
      { name: `pass & <ok> " ' ]]>\n`, outcome: "passed" },
      { name: `fail ' < &`, outcome: "failure", type: `assert "<&>`, message, output: `detail\n${message}` },
      { name: `error " > &`, outcome: "error", type: "provider", message: `<http> ${message}` },
      { name: "skip", outcome: "skipped", message: `missing '${message}'` }
    ]
  };
  expect(parseJunitXml(junitXml(report))).toStrictEqual({
    name, tests: 4, failures: 1, errors: 1, skipped: 1, properties: { [property]: message, runB: "b-0" },
    cases: [
      { name: `pass & <ok> " ' ]]>\n`, classname: name },
      { name: `fail ' < &`, classname: name, failure: { type: `assert "<&>`, message }, systemOut: `detail\n${message}` },
      { name: `error " > &`, classname: name, error: { type: "provider", message: `<http> ${message}` } },
      { name: "skip", classname: name, skipped: { message: `missing '${message}'` } }
    ]
  });
});

describe("evalSuiteExitCode", () => {
  it.each([
    { label: "all pass", result: suite(passed), gated: 0, plain: 0 },
    { label: "one judged failure", result: suite(passed, failed), gated: 1, plain: 1 },
    { label: "one error alongside a pass", result: suite(passed, errored), gated: 3, plain: 1 },
    { label: "judged failure outranks an error", result: suite(errored, failed), gated: 1, plain: 1 },
    { label: "all errors", result: suite(errored, caseResult("second-error", { error: "timeout" })), gated: 3, plain: 1 },
    { label: "repeated case with an error uses its pass flag", result: suite(onePassInTwo(errored)), gated: 1, plain: 1 }
  ])("uses gated and plain exits for $label", ({ result, gated, plain }) => {
    expect(evalSuiteExitCode(result, true)).toBe(gated);
    expect(evalSuiteExitCode(result, false)).toBe(plain);
  });
});

describe("evalCompareExitCode", () => {
  it.each([
    { label: "no regressions or errors", regressed: 0, errored: 0, gated: 0 },
    { label: "regressions", regressed: 2, errored: 0, gated: 1 },
    { label: "errors", regressed: 0, errored: 2, gated: 3 },
    { label: "regressions alongside errors", regressed: 1, errored: 2, gated: 1 }
  ])("uses gated and plain exits for $label", ({ regressed, errored, gated }) => {
    expect(evalCompareExitCode({ regressed, errored }, true)).toBe(gated);
    expect(evalCompareExitCode({ regressed, errored }, false)).toBe(0);
  });
});

describe("evalCaseFailureMessage", () => {
  it("lists only the failed required judges in judge order", () => {
    const result = caseResult("required-judges", { judgeResults: [
      judge("optional", "optional reason", { required: false }),
      judge("must-a", "missing a"), judge("good", "matched", { passed: true, score: 1 }), judge("must-b", "missing b")
    ] });
    expect(evalCaseFailureMessage(result)).toBe("must-a: missing a; must-b: missing b");
  });

  it("lists all failed judges when none are required", () => {
    const result = caseResult("optional-judges", { judgeResults: [
      judge("good", "matched", { passed: true, score: 1 }),
      judge("optional-a", "missing a", { required: false }), judge("optional-b", "missing b", { required: false })
    ] });
    expect(evalCaseFailureMessage(result)).toBe("optional-a: missing a; optional-b: missing b");
  });

  it("reports the score to three decimals when no judge failed", () => {
    const result = caseResult("low-score", { score: 0.8126, judgeResults: [judge("good", "matched", { passed: true, score: 0.8126 })] });
    expect(evalCaseFailureMessage(result)).toBe("score 0.813 is below the pass threshold");
  });

  it("appends the pass tally for a repeated case", () => {
    expect(evalCaseFailureMessage(onePassInTwo(failed))).toBe("expected: missing expected text (runs passed 1/2)");
  });

  it("prefixes the first failed conversation turn and uses its judges", () => {
    const turnResults = [
      { ...passed, turn: 1 }, { ...failed, turn: 2 },
      { ...failed, turn: 3, judgeResults: [judge("later", "a different failure")] }
    ];
    const result = { ...failed, input: passed.input, score: 1 / 3, turnResults };
    expect(evalCaseFailureMessage(result)).toBe("turn 2 of 3: expected: missing expected text");
  });
});

it("reports the first errored conversation turn after a judged failure", () => {
  const turnResults = [
    { ...failed, turn: 1 }, { ...errored, turn: 2 }, { ...errored, turn: 3, error: "later timeout" }
  ];
  const result = { ...errored, input: failed.input, turnResults };
  expect(evalCaseErrorMessage(result)).toBe("turn 2 of 3: provider unavailable");
  expect(evalErroredTurnLabel(result)).toBe(" at turn 2 of 3");
  expect(evalCaseErrorMessage(errored)).toBe("provider unavailable");
  expect(evalErroredTurnLabel(errored)).toBe("");
});

async function reportDir(): Promise<string> {
  const scratch = fileURLToPath(new URL("../../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "eval-ci-gate-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("writeJunitReport", () => {
  const report: JunitReport = { name: "disk & <suite>", cases: [{ name: "case", outcome: "passed" }] };

  it("creates nested directories and writes a UTF-8 JUnit report", async () => {
    const file = path.join(await reportDir(), "nested", "reports", "gate.xml");
    await writeJunitReport(file, { ...report, name: `${report.name} \u{1F680}` });
    expect(parseJunitXml(await readFile(file, "utf8"))).toStrictEqual({
      name: "disk & <suite> \u{1F680}", tests: 1, failures: 0, errors: 0, skipped: 0, properties: {},
      cases: [{ classname: "disk & <suite> \u{1F680}", name: "case" }]
    });
  });

  it("throws a usage error when a regular file blocks the report directory", async () => {
    const blocker = path.join(await reportDir(), "regular-file");
    await writeFile(blocker, "sentinel");
    const file = path.join(blocker, "report.xml");
    const write = writeJunitReport(file, report);
    await expect(write).rejects.toBeInstanceOf(OmegaCliUsageError);
    await expect(write).rejects.toMatchObject({ code: "OMEGA_CLI_USAGE", exitCode: 2, message: expect.stringContaining(file) });
    expect(await readFile(blocker, "utf8")).toBe("sentinel");
  });
});

describe("parseJunitXml", () => {
  const declaration = '<?xml version="1.0"?>';
  const totals = 'tests="1" failures="0" errors="0" skipped="0"';
  const document = (testcase: string, suiteTotals = totals) =>
    `${declaration}<testsuites ${totals}><testsuite name="suite" ${suiteTotals}>${testcase}</testsuite></testsuites>`;
  const valid = document('<testcase name="case"/>');

  it("decodes attribute and text references without decoding the result a second time", () => {
    const xml = document(`<testcase name='&quot;&apos;&lt;&gt;&amp;&amp;lt;&#10;&#x41;&#x1F680;'><system-out>raw\r\n> text &#13;</system-out></testcase>`);
    expect(parseJunitXml(xml).cases).toStrictEqual([{ name: `"'<>&&lt;\nA\u{1F680}`, systemOut: "raw\n> text \r" }]);
  });

  it.each([
    { label: "a missing declaration", xml: valid.slice(declaration.length), reason: /expected an XML 1\.0 declaration/u },
    { label: "a malformed declaration", xml: valid.replace('"1.0"', "1.0"), reason: /expected an XML 1\.0 declaration/u },
    { label: "unbalanced tags", xml: document('<testcase name="case"></wrong>'), reason: /expected <\/testcase>/u },
    { label: "unquoted attributes", xml: document("<testcase name=case/>"), reason: /expected a quoted value/u },
    { label: "duplicate attributes", xml: document('<testcase name="a" name="b"/>'), reason: /duplicate attribute name/u },
    { label: "a raw angle bracket in an attribute", xml: document('<testcase name="a<b"/>'), reason: /raw '<' in attribute name/u },
    { label: "a raw angle bracket in text", xml: document('<testcase name="case"><system-out>a < b</system-out></testcase>'), reason: /expected an element or attribute name/u },
    { label: "a bare ampersand", xml: document('<testcase name="case"><system-out>x & y</system-out></testcase>'), reason: /bare '&'/u },
    { label: "an unknown entity", xml: document('<testcase name="&unknown;"/>'), reason: /unknown or malformed entity &unknown;/u },
    { label: "a raw CDATA terminator", xml: document('<testcase name="case"><system-out>]]></system-out></testcase>'), reason: /character data/u },
    { label: "a raw C0 control", xml: document('<testcase name="\u0001"/>'), reason: /XML 1\.0 forbids a character/u },
    { label: "a lone surrogate", xml: document('<testcase name="\uD800"/>'), reason: /XML 1\.0 forbids a character/u },
    { label: "raw U+FFFE", xml: document('<testcase name="\uFFFE"/>'), reason: /XML 1\.0 forbids a character/u },
    { label: "raw U+FFFF", xml: document('<testcase name="\uFFFF"/>'), reason: /XML 1\.0 forbids a character/u },
    { label: "a forbidden numeric character reference", xml: document('<testcase name="&#xD800;"/>'), reason: /XML 1\.0 forbids character reference/u },
    { label: "a numeric character reference outside Unicode", xml: document('<testcase name="&#x110000;"/>'), reason: /character reference out of range/u },
    { label: "a second root", xml: `${valid}<testsuites/>`, reason: /unexpected content after the root/u },
    { label: "divergent outer and inner totals", xml: document('<testcase name="case"/>', totals.replace('tests="1"', 'tests="2"')), reason: /tests count differs/u }
  ])("rejects $label", ({ xml, reason }) => {
    expect(() => parseJunitXml(xml)).toThrow(reason);
  });
});
