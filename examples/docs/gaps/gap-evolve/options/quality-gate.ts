// Options of createQualityGatedEvaluator: what counts as correct, how robust a version must be to
// pass, and how the tie-break and the probe battery are set. Two slugify versions are scored.
import { createQualityGatedEvaluator, type QualityGateConfig } from "@omega/core";

type Fn = (title: unknown) => unknown;
const SPEC = [
  ["Hello World", "hello-world"], ["  Trim  me ", "trim-me"], ["Rock & Roll", "rock-roll"]
];
const INPUTS: unknown[] = ["", "Café", 42, null, "a ".repeat(500)];
const VERSIONS = {
  "robust-not-right": "(t) => String(t ?? '').trim().toLowerCase().replace(/\\s+/g, '-')",
  "right-not-robust": "(t) => t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join('-')"
};

export async function main() {
  const cases: Record<string, QualityGateConfig> = {
    "defaults": {},
    "correctnessGate 0.6": { correctnessGate: 0.6 }, // (1)
    "robustnessFloor 0.8": { robustnessFloor: 0.8 }, // (2)
    "complexityEpsilon 0": { complexityEpsilon: 0 }, // (3)
    "referenceChars 50": { complexityReferenceChars: 50 },
    "fuzzSeed 3": { fuzzSeed: 3 } // (4)
  };
  const lines: string[] = [];
  for (const [label, config] of Object.entries(cases)) {
    const gate = createQualityGatedEvaluator({
      loader: { load: (src) => new Function(`return (${src})`)() },
      spec: {
        run: (fn) => ({ passing: SPEC.filter(([i, o]) => (fn as Fn)(i) === o).length, total: 3 })
      },
      fuzz: {
        generate: (seed) => INPUTS.slice(0, seed === 3 ? 3 : undefined).map((input, i) => ({
          id: `probe-${i}`,
          invoke: (fn: unknown) => (fn as Fn)(input),
          invariant: (out: unknown) => typeof out === "string"
        }))
      },
      config
    });
    for (const [name, source] of Object.entries(VERSIONS)) {
      const r = await gate.evaluateDetailed(source);
      const probes = `${r.fuzzSurvived}/${r.fuzzTotal}`;
      lines.push(`${label.padEnd(20)} ${name} passes ${String(r.passes).padEnd(5)} ` +
        `fitness ${r.fitness.toFixed(4)} spec ${r.specPassing}/${r.specTotal} probes ${probes}`);
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
