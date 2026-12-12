// Model-backed scripted toy: edit a string-held function and score supplied cases.
// The write callback changes SOURCE, not framework files. Metadata is returned with generation +1 per retained candidate by
// the function-string API; this is not an integrated framework-rewrite demonstration.
import { recursivelySelfImprove, ChatCompletionsCompatibleProvider } from "../../packages/core/dist/index.js";

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("OPENAI_API_KEY is required for this model-backed function-string toy.");
const baseUrl = process.env.OPENAI_BASE_URL ?? process.env.OMEGA_MODEL_BASE_URL ?? "https://api.openai.com/v1";
const provider = new ChatCompletionsCompatibleProvider({ id: "rsi-codegen", model: process.env.OMEGA_MODEL ?? "gpt-4o-mini", baseUrl, apiKey });

// 0-indexed Fibonacci with seven supplied cases, not a held-out evaluation.
const GOAL = "A JS arrow function (n)=>number returning the n-th Fibonacci number, 0-indexed: fib(0)=0, fib(1)=1, fib(2)=1, fib(3)=2, ...";
const TESTS = [[0,0],[1,1],[2,1],[5,5],[10,55],[15,610],[20,6765]];

// Initial function string: returns its input, matching only some supplied cases.
let SOURCE = "(n) => n";

const artifact = { readSource: () => SOURCE, writeSource: (s) => { SOURCE = s; } };

// Execute the expression in this process and count exact case matches.
const evaluator = { async evaluate(src) {
  let fn;
  try { fn = eval("(" + src + ")"); if (typeof fn !== "function") return { passes:false, fitness:0 }; }
  catch { return { passes:false, fitness:0 }; }
  let correct = 0, ran = true;
  for (const [inp,exp] of TESTS) { try { if (fn(inp) === exp) correct++; } catch { ran = false; } }
  return { passes: ran, fitness: correct / TESTS.length };
}};

// Ask the model for a replacement function expression, not repository edits.
const codegen = { async improve(currentSource, goal, priorFailures) {
  const fails = priorFailures.map(f=>`- ${f.phase}: ${f.reason}`).join("\n") || "(none yet)";
  const r = await provider.generate({
    agent: { id:"rsi", name:"rsi", instructions:"Rewrite the supplied function expression.", model:"gpt-4o-mini" },
    messages: [
      { role:"system", content:"You rewrite a JS arrow function to satisfy a goal. Output ONLY the function expression, no prose, no code fences." },
      { role:"user", content:`Current source:\n${currentSource}\n\nGoal: ${goal}\n\nPrior failures:\n${fails}\n\nReturn the corrected arrow function only.` }
    ], tools: [], modalities: ["text"]
  });
  let src = (typeof r.content === "string" ? r.content : "").trim().replace(/^```[a-z]*\n?/i,"").replace(/```$/,"").trim();
  return { source: src };
}};

const consciousness = { memory: ["seed: solve fibonacci"], learnings: [], identity: { name:"FunctionStringToy", lineage:"v0" }, generation: 0 };
const baseline = await evaluator.evaluate(SOURCE);
const percent = (fitness) => (fitness * 100).toFixed(1);

console.log("=== STRING-HELD FUNCTION TOY ===");
console.log("seed source:", SOURCE);
console.log(`baseline: ${Math.round(baseline.fitness * TESTS.length)}/${TESTS.length} cases (${percent(baseline.fitness)}%)`);
const result = await recursivelySelfImprove(
  { artifact, goal: GOAL, codegen, evaluator, consciousness, priorEvaluation: baseline },
  { maxGenerations: 5, budget: 8 }
);
console.log("\n=== FUNCTION-STRING SCORE HISTORY ===");
for (const g of result.lineage) console.log(`  gen ${g.generation}: fitness=${g.fitness.toFixed(3)} hash=${g.sourceHash.slice(0,10)}`);
console.log("\nfinal fitness:", result.finalFitness, "| stopped:", result.stoppedReason);
console.log("final source:", result.finalSource);
console.log("final metadata: generation", result.finalConsciousness.generation, "| identity", JSON.stringify(result.finalConsciousness.identity), "| memory items", result.finalConsciousness.memory.length);
console.log(`\ncase scores: baseline ${percent(baseline.fitness)}% -> final ${percent(result.finalFitness)}%`);
console.log("The artifact callback only writes the function string; it does not write framework files.");
