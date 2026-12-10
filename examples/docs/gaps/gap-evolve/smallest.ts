// Production "Evolution and self-improvement", smallest working example: a coder model proposes a
// new version of a small function, an evaluator runs a spec battery and edge-case probes against
// each version, and the loop keeps a version only when it scores higher than the one before.
import { createQualityGatedEvaluator, recursivelySelfImprove, runAgent } from "@omega/core";

type Slugify = (title: unknown) => unknown;
const SPEC = [
  ["Hello World", "hello-world"],
  ["  Trim  me ", "trim-me"],
  ["Rock & Roll", "rock-roll"]
];
const PROBES: unknown[] = ["", "Café Crème", "a b ".repeat(2_000), 42, null];
const code = (reply: unknown) => String(reply).replace(/^```\w*\n|\n?```\s*$/g, "").trim();

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  let source = "(title) => title.toLowerCase().replace(/ /g, '-')";
  let proposed = source; // the coder's latest proposal, kept or not
  const evaluator = createQualityGatedEvaluator({
    loader: { load: (src) => new Function(`return (${src})`)() }, // (1)
    spec: { // (2)
      run: (fn) => ({
        passing: SPEC.filter(([input, want]) => (fn as Slugify)(input) === want).length,
        total: SPEC.length
      })
    },
    fuzz: { // (3)
      generate: () => PROBES.map((input, i) => ({
        id: `probe-${i}`,
        invoke: (fn: unknown) => (fn as Slugify)(input),
        invariant: (out: unknown) => typeof out === "string"
      }))
    }
  });
  const coder = { name: "Coder", instructions: "Reply with one JavaScript arrow function.", model };

  const result = await recursivelySelfImprove({
    artifact: { readSource: () => source, writeSource: (next) => { source = next; } }, // (4)
    goal: "slugify(title): lowercase words joined by single hyphens; never throw",
    codegen: { // (5)
      improve: async (current, goal) => {
        const reply = await runAgent(coder, `Goal: ${goal}\nCurrent version:\n${current}`);
        proposed = code(reply.content);
        return { source: proposed };
      }
    },
    evaluator,
    consciousness: { memory: [], learnings: [], identity: {}, generation: 0 }
  }, { maxGenerations: 4, budget: 4 }); // (6)

  for (const step of result.lineage) {
    console.log(`generation ${step.generation}  fitness ${step.fitness.toFixed(3)}`);
  }
  const final = await evaluator.evaluateDetailed(source);
  const tried = 4 - result.budgetRemaining;
  console.log(`stopped: ${result.stoppedReason}, ${tried} candidates tried`);
  const spec = `${final.specPassing}/${final.specTotal}`;
  console.log(`kept: spec ${spec}, probes ${final.fuzzSurvived}/${final.fuzzTotal}`);

  // What improved, what the adoption gate decided, and how to undo it, from the loop's own records.
  const first = result.lineage[0]!, last = result.lineage.at(-1)!, kept = result.lineage.length - 1;
  const f = (n: number) => n.toFixed(3), hash = (h: string) => h.slice(0, 12);
  const fitness = `slugify fitness ${f(first.fitness)} -> ${f(last.fitness)}`;
  console.log(kept > 0
    ? `improved: ${fitness} (${kept} of ${tried} candidates kept)`
    : `improved: none, ${fitness}, refused`);
  const chain = result.lineage.map((step) => f(step.fitness)).join(" -> ");
  let gate = `gate: fitness gate (passes && fitness > prior) ` +
    (kept > 0 ? `pass ${kept} of ${tried} (${chain})` : `refuse ${tried} of ${tried}`);
  const refused = tried > kept ? await evaluator.evaluateDetailed(proposed) : undefined;
  if (refused) {
    const op = refused.fitness > last.fitness ? ">" : "<=";
    gate += `, refuse candidate ${tried} ` +
      `(passes ${refused.passes}, fitness ${f(refused.fitness)} ${op} ${f(last.fitness)})`;
  }
  console.log(gate);
  console.log(`rollback: await result.rollback() -> restores generation ${first.generation} source ` +
    `sha256 ${hash(first.sourceHash)} (prior to generation ${last.generation} sha256 ${hash(last.sourceHash)})`);
  return { result, source, final, refused };
}

if (process.argv[1] === import.meta.filename) await main();
