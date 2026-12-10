// The code writer's contract: the three test assertions, a diagnosis that fixes a wrong test
// ("fix-call") instead of the code, how often the forge calls the writer and the diagnosis, and
// the admission probe that runs after the tests pass.
import {
  RuntimeToolForge,
  type DiagnosePort,
  type ForgedTest,
  type IterativeCodegenPort,
  type JsonObject
} from "@omega/core";

const SLUGIFY = "function slugify(input) { if (typeof input.text !== 'string') " +
  "throw new Error('text must be a string'); return { slug: input.text.toLowerCase()" +
  ".replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') }; }";

const tests: ForgedTest[] = [
  { name: "equals", input: { text: "Hello, World" }, assertion: "equals", // (1)
    expected: { slug: "hello-world" } },
  { name: "throws", input: { text: 42 }, assertion: "throws", expected: null }, // (2)
  { name: "matches", input: { text: "Release 2.0" }, assertion: "matches", // (3)
    expected: "release-2-0" },
  { name: "wrong expectation", input: { text: "Omega Docs" }, assertion: "equals",
    expected: { slug: "omega_docs" } } // (4)
];

export const calls = { generate: 0, diagnose: 0 };
const writer: IterativeCodegenPort = {
  generate: () => {
    calls.generate += 1;
    return { code: SLUGIFY, description: "Turn a title into a URL slug.", tests,
      inputSchema: { text: { type: "string" } } };
  }
};
const diagnose: DiagnosePort = (attempt) => { // (5)
  calls.diagnose += 1;
  return {
    kind: "fix-call",
    explanation: `The test expected the wrong separator: ${attempt.failedTests.join(", ")}.`,
    patchedCode: attempt.code,
    patchedTests: attempt.tests.map((test) => test.name === "wrong expectation"
      ? { ...test, expected: { slug: "omega-docs" } }
      : test)
  };
};

const STRICT = "function parse_semver(input) { const m = /^(\\d+)\\.(\\d+)\\.(\\d+)$/" +
  ".exec(input.version); if (!m) throw new Error('not a version'); " +
  "return { major: +m[1], minor: +m[2], patch: +m[3] }; }";
const strictWriter = (version: JsonObject): IterativeCodegenPort => ({
  generate: () => ({
    code: STRICT,
    description: "Parse a semantic version.",
    tests: [{ name: "1.4.2", input: { version: "1.4.2" }, assertion: "equals",
      expected: { major: 1, minor: 4, patch: 2 } }],
    inputSchema: { version }
  })
});

type Round = { verdict: string; failedTests: string[]; diagnosis?: { kind: string };
  sandboxResult: { reason?: string } };

export async function main() {
  const forge = new RuntimeToolForge({ codegen: writer, diagnose });
  const outcome = await forge.forge({ capability: "slugify", reason: "No slug tool.", turn: 1 });
  const lines = (outcome.result as { rounds: Round[] }).rounds.map((round, index) =>
    `round ${index + 1}: ${round.verdict}` +
    (round.failedTests.length ? ` failed=[${round.failedTests}]` : "") +
    (round.diagnosis ? ` diagnosis=${round.diagnosis.kind}` : ""));
  lines.push(`adopted=${outcome.adopted}; writer called ${calls.generate}x, ` +
    `diagnosis called ${calls.diagnose}x`); // (6)

  const strict = await new RuntimeToolForge({ codegen: strictWriter({ type: "string" }), maxIterations: 1 })
    .forge({ capability: "parse_semver", reason: "No version parser.", turn: 1 }); // (7)
  lines.push(`strict parser: adopted=${strict.adopted}`);
  const example = await new RuntimeToolForge({ codegen: strictWriter({ type: "string", examples: ["1.4"] }),
    maxIterations: 1 }).forge({ capability: "parse_semver", reason: "No version parser.", turn: 1 }); // (8)
  const reason = (example.result as { rounds: Round[] }).rounds[0]!.sandboxResult.reason ?? "";
  lines.push(`strict parser, schema example "1.4": adopted=${example.adopted}; ${reason.split(",")[0]}`);
  for (const line of lines) console.log(line);
  return { lines, forge };
}

if (process.argv[1] === import.meta.filename) await main();
