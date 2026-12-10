// What `app.simulate` does with a malformed scenario. As in an eval suite, a scenario's judge kinds
// are checked before the turns run. Prints one line per case.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { agent, createOmega, echoModel, type DefineSimulationScenarioOptions, type EvalJudgeSpec } from "@omega/core";

export const CASES: readonly (readonly [string, DefineSimulationScenarioOptions])[] = [
  ["no turns", { name: "Empty", turns: [] }],
  ["unknown judge kind", { name: "Typo", turns: [{ input: "Hi", judges: [{ kind: "output.fuzzy" } as unknown as EvalJudgeSpec] }] }],
  ["mis-cased sequence mode", {
    name: "Mode",
    turns: [{ input: "Hi", judges: [{ kind: "tool.sequence", params: { names: [], mode: "Exact" } }] }]
  }]
];

export async function main(): Promise<string[]> {
  const turnsRun: string[] = [];
  const echo = echoModel();
  const app = createOmega({
    providers: [{ ...echo, id: "echo", generate: (request) => (turnsRun.push("run"), echo.generate(request)) }],
    agents: [agent({ name: "Echo desk", instructions: "Repeat the request.", model: "echo" })]
  });
  const lines: string[] = [];
  for (const [label, scenario] of CASES) {
    const before = turnsRun.length;
    const outcome = await app.simulate(scenario).then(
      (result) => `passed: ${result.passed}`,
      (error: Error) => `throws: ${error.message}`
    );
    lines.push(`${label}: ${outcome} (model calls: ${turnsRun.length - before})`);
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
