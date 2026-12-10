// Production "Evolution and self-improvement", complex example: pick a winner among three versions
// of a function when each check is one held-out case. Every evaluation runs a verify command in a
// sandbox against one case; a Beta posterior per version counts passes and fails; Thompson
// sampling spends the next run on the version most likely to be best; the loop stops as soon as
// one version beats the current one and every other version with probability 0.95.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BayesianSourcePopulation,
  LocalSandbox,
  selectRobustWinner,
  thompsonAllocate
} from "@omega/core";

const CASES = [
  ["$5", 500], ["$1,234.50", 123450], ["12.3", 1230],
  [" $ 42.00 ", 4200], ["$0.99", 99], ["$1,000,000", 100000000]
];
const CHECK = `import { parsePrice } from "./candidate.mjs";
const cases = ${JSON.stringify(CASES)};
const [text, want] = cases[Number(process.argv[2])];
const got = parsePrice(text);
if (got !== want) {
  console.error(\`parsePrice(\${JSON.stringify(text)}) = \${got}, want \${want}\`);
  process.exit(1);
}
`;

export async function main(seed = 5) {
  const sandbox = new LocalSandbox({ mode: "local", root: mkdtempSync(join(tmpdir(), "prices-")) });
  await sandbox.writeFile("check.mjs", CHECK); // (1)
  const nextCase = new Map<string, number>();
  const lastFailure = new Map<string, string>();
  const verify = async (id: string, source: string) => { // (2)
    const index = (nextCase.get(id) ?? 0) % CASES.length;
    nextCase.set(id, index + 1);
    await sandbox.writeFile("candidate.mjs", `export const parsePrice = ${source};\n`);
    const ran = await sandbox.run({ command: "node", args: ["check.mjs", String(index)] });
    if (ran.exitCode !== 0) lastFailure.set(id, ran.stderr.trim());
    return ran.exitCode === 0;
  };

  const population = new BayesianSourcePopulation(); // (3)
  const current = population.addVersion({
    id: "current", source: "(t) => Math.round(Number(t.slice(1)) * 100)"
  });
  population.addVersion({
    id: "parse-float", source: "(t) => Math.round(parseFloat(t.replace('$', '')) * 100)"
  });
  population.addVersion({
    id: "strip-all", source: "(t) => Math.round(Number(t.replace(/[^0-9.]/g, '')) * 100)"
  });

  let state = seed >>> 0;
  const sampler = { uniform: () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32 };
  let winner = null;
  let runs = 0;
  for (; runs < 60 && winner === null; runs += 1) {
    const baseline = population.getVersion(current.id)!;
    winner = selectRobustWinner(population.activeVersions(), baseline, 0.95, sampler); // (4)
    if (winner !== null) break;
    const pick = thompsonAllocate(population.activeVersions(), sampler); // (5)
    population.observe(pick.id, await verify(pick.id, pick.source));
  }

  for (const v of population.activeVersions()) {
    const { passes, fails, mean } = v.posterior;
    const failure = lastFailure.has(v.id) ? `  last failure: ${lastFailure.get(v.id)}` : "";
    const line = `${v.id.padEnd(12)} ${passes} passed, ${fails} failed, mean ${mean.toFixed(2)}`;
    console.log(line + failure);
  }
  console.log(`winner: ${winner?.id ?? "none"} after ${runs} sandboxed checks`);
  return { winner, population, runs };
}

if (process.argv[1] === import.meta.filename) await main();
