import { describe, expect, it } from "vitest";
import {
  hashSource,
  improveOwnSource,
  recursivelySelfImprove,
  type AgentConsciousness,
  type SourceArtifactPort,
  type SourceCodegenPort,
  type SourceEvaluationPort
} from "./recursive-source-improvement.js";

class InMemorySourceArtifact implements SourceArtifactPort {
  constructor(private source: string) {}

  readSource(): string {
    return this.source;
  }

  writeSource(source: string): void {
    this.source = source;
  }

  snapshot(): string {
    return this.source;
  }
}

interface ExecutedProgram {
  readonly generation: number;
  solve(input: number): unknown;
}

const executableEvaluator: SourceEvaluationPort = {
  async evaluate(source) {
    const program = executeProgram(source);
    const cases = [1, 2, 3];
    const outputs = cases.map((input) => program.solve(input));
    const passes = outputs.every((output) => typeof output === "number" && Number.isFinite(output));
    const fitness = passes
      ? outputs.reduce((sum, output) => sum + (output as number), 0)
      : Number.NEGATIVE_INFINITY;

    return { passes, fitness };
  }
};

function sourceForGeneration(generation: number): string {
  return [
    `const generation = ${generation};`,
    "module.exports = {",
    "  generation,",
    "  solve(input) {",
    "    return input + generation;",
    "  }",
    "};"
  ].join("\n");
}

function executeProgram(source: string): ExecutedProgram {
  const module = { exports: {} as Record<string, unknown> };
  const loader = new Function("module", "exports", `${source}\nreturn module.exports;`);
  return loader(module, module.exports) as ExecutedProgram;
}

function consciousness(generation = 0): AgentConsciousness {
  return {
    memory: [{ episode: "kept prior source rollback and benchmark result" }],
    learnings: ["prefer strictly fitness-improving code only"],
    identity: { agentId: "omega-seed", continuity: "same-agent" },
    generation
  };
}

describe("recursive source improvement", () => {
  it("adopts a sandbox-passing source improvement and rolls back to the exact prior source", async () => {
    const original = sourceForGeneration(0);
    const improved = sourceForGeneration(1);
    const artifact = new InMemorySourceArtifact(original);
    const codegen: SourceCodegenPort = {
      async improve(currentSource, goal, priorFailures) {
        expect(currentSource).toBe(original);
        expect(goal).toBe("increase executed source fitness");
        expect(priorFailures).toEqual([]);
        return { source: improved };
      }
    };

    const result = await improveOwnSource({
      artifact,
      goal: "increase executed source fitness",
      codegen,
      evaluator: executableEvaluator,
      consciousness: consciousness()
    });

    expect(result.adopted).toBe(true);
    expect(result.fitnessAfter).toBeGreaterThan(result.fitnessBefore);
    expect(result.newSource).toBe(improved);
    expect(artifact.snapshot()).toBe(improved);
    expect(executeProgram(artifact.snapshot()).solve(10)).toBe(11);

    await result.rollback();
    expect(artifact.snapshot()).toBe(original);
    expect(hashSource(artifact.snapshot())).toBe(hashSource(original));
  });

  it("rejects a regression candidate without mutating the current source", async () => {
    const original = sourceForGeneration(1);
    const regression = sourceForGeneration(-1);
    const artifact = new InMemorySourceArtifact(original);
    const codegen: SourceCodegenPort = {
      async improve() {
        return { source: regression };
      }
    };

    const result = await improveOwnSource({
      artifact,
      goal: "increase executed source fitness",
      codegen,
      evaluator: executableEvaluator,
      consciousness: consciousness(1)
    });

    expect(result.adopted).toBe(false);
    expect(result.candidatePassed).toBe(true);
    expect(result.candidateFitness).toBeLessThan(result.fitnessBefore);
    expect(result.fitnessAfter).toBe(result.fitnessBefore);
    expect(result.newSource).toBe(original);
    expect(artifact.snapshot()).toBe(original);
  });

  it("preserves consciousness state and increments generation on adoption", async () => {
    const priorConsciousness = consciousness(7);
    const artifact = new InMemorySourceArtifact(sourceForGeneration(0));
    const codegen: SourceCodegenPort = {
      async improve() {
        return { source: sourceForGeneration(1) };
      }
    };

    const result = await improveOwnSource({
      artifact,
      goal: "increase executed source fitness",
      codegen,
      evaluator: executableEvaluator,
      consciousness: priorConsciousness
    });

    expect(result.adopted).toBe(true);
    expect(result.consciousness.generation).toBe(8);
    expect(result.consciousness.memory).toBe(priorConsciousness.memory);
    expect(result.consciousness.learnings).toBe(priorConsciousness.learnings);
    expect(result.consciousness.identity).toBe(priorConsciousness.identity);
  });

  it("recursively compounds two executed source improvements with consciousness transfer", async () => {
    const initial = sourceForGeneration(0);
    const artifact = new InMemorySourceArtifact(initial);
    const priorConsciousness = consciousness(0);
    const improvedFrom: number[] = [];
    const codegen: SourceCodegenPort = {
      async improve(currentSource) {
        const program = executeProgram(currentSource);
        improvedFrom.push(program.generation);
        return { source: sourceForGeneration(program.generation + 1) };
      }
    };

    const result = await recursivelySelfImprove(
      {
        artifact,
        goal: "increase executed source fitness",
        codegen,
        evaluator: executableEvaluator,
        consciousness: priorConsciousness
      },
      { maxGenerations: 2, budget: 2 }
    );

    expect(improvedFrom).toEqual([0, 1]);
    expect(result.lineage).toHaveLength(3);
    expect(result.lineage.map((entry) => entry.generation)).toEqual([0, 1, 2]);
    expect(result.lineage[1]?.fitness).toBeGreaterThan(result.lineage[0]?.fitness ?? Number.POSITIVE_INFINITY);
    expect(result.lineage[2]?.fitness).toBeGreaterThan(result.lineage[1]?.fitness ?? Number.POSITIVE_INFINITY);
    expect(new Set(result.lineage.map((entry) => entry.sourceHash)).size).toBe(3);
    expect(result.finalSource).toBe(sourceForGeneration(2));
    expect(artifact.snapshot()).toBe(sourceForGeneration(2));
    expect(executeProgram(result.finalSource).solve(10)).toBe(12);
    expect(result.finalConsciousness.generation).toBe(2);
    expect(result.finalConsciousness.memory).toBe(priorConsciousness.memory);
    expect(result.finalConsciousness.learnings).toBe(priorConsciousness.learnings);
    expect(result.finalConsciousness.identity).toBe(priorConsciousness.identity);
    expect(result.finalFitness).toBe(result.lineage[2]?.fitness);

    await result.rollback();
    expect(artifact.snapshot()).toBe(initial);
  });

  it("does not re-evaluate the unchanged prior source each generation (expensive-evaluator cost guard)", async () => {
    // Regression: the driver evaluated the initial source, then improveOwnSource RE-evaluated the same
    // prior source again before codegen — doubling cost every generation. With an expensive evaluator
    // (a multi-minute Terminal-Bench run) that wasted whole runs. Two adopted generations must cost
    // exactly 3 evaluations: 1 initial + 1 per candidate. NOT 5 (1 + 2*(prior + candidate)).
    let evaluations = 0;
    const countingEvaluator: SourceEvaluationPort = {
      async evaluate(source) {
        evaluations += 1;
        return executableEvaluator.evaluate(source);
      }
    };
    const artifact = new InMemorySourceArtifact(sourceForGeneration(0));
    const codegen: SourceCodegenPort = {
      async improve(currentSource) {
        return { source: sourceForGeneration(executeProgram(currentSource).generation + 1) };
      }
    };

    const result = await recursivelySelfImprove(
      { artifact, goal: "increase executed source fitness", codegen, evaluator: countingEvaluator, consciousness: consciousness(0) },
      { maxGenerations: 2, budget: 2 }
    );

    expect(result.lineage).toHaveLength(3);
    expect(result.finalSource).toBe(sourceForGeneration(2));
    expect(evaluations).toBe(3);
  });

  it("stops immediately when the initial source already passes (opt-in) without codegen or extra evals", async () => {
    // Binary pass/fail callers (a Terminal-Bench task already at reward 1.0): attempting a generation can
    // never adopt, so it just burns a ~30-min evaluation. With stopWhenInitialPasses + a supplied
    // initialEvaluation, the engine must stop with zero codegen and zero further evaluations.
    let evaluations = 0;
    let codegenCalls = 0;
    const countingEvaluator: SourceEvaluationPort = {
      async evaluate(source) {
        evaluations += 1;
        return executableEvaluator.evaluate(source);
      }
    };
    const artifact = new InMemorySourceArtifact(sourceForGeneration(0));
    const codegen: SourceCodegenPort = {
      async improve() {
        codegenCalls += 1;
        return { source: sourceForGeneration(1) };
      }
    };

    const result = await recursivelySelfImprove(
      {
        artifact,
        goal: "increase executed source fitness",
        codegen,
        evaluator: countingEvaluator,
        consciousness: consciousness(0),
        priorEvaluation: { passes: true, fitness: 6 }
      },
      { maxGenerations: 2, budget: 2, stopWhenInitialPasses: true }
    );

    expect(result.stoppedReason).toBe("already_passing");
    expect(result.lineage).toHaveLength(1);
    expect(result.finalSource).toBe(sourceForGeneration(0));
    expect(codegenCalls).toBe(0);
    expect(evaluations).toBe(0); // supplied priorEvaluation reused; nothing re-measured
    expect(result.budgetRemaining).toBe(2);
  });

  it("requires recursive candidates to clear minFitnessDelta before adoption", async () => {
    const sourceForFitness = (fitness: number) => `// fitness:${fitness}`;
    const thresholdEvaluator: SourceEvaluationPort = {
      async evaluate(source) {
        const match = /fitness:([0-9.]+)/.exec(source);
        if (match === null) {
          return { passes: false, fitness: Number.NEGATIVE_INFINITY };
        }
        return { passes: true, fitness: Number(match[1]) };
      }
    };

    const weakOriginal = sourceForFitness(1);
    const weakCandidate = sourceForFitness(1.1);
    const weakArtifact = new InMemorySourceArtifact(weakOriginal);

    const weakResult = await recursivelySelfImprove(
      {
        artifact: weakArtifact,
        goal: "increase fitness past threshold",
        codegen: {
          async improve() {
            return { source: weakCandidate };
          }
        },
        evaluator: thresholdEvaluator,
        consciousness: consciousness(0)
      },
      { maxGenerations: 1, budget: 1, minFitnessDelta: 0.2 }
    );

    expect(weakResult.lineage).toHaveLength(1);
    expect(weakResult.finalSource).toBe(weakOriginal);
    expect(weakResult.finalFitness).toBe(1);
    expect(weakResult.finalConsciousness.generation).toBe(0);
    expect(weakResult.stoppedReason).toBe("no_improvement");
    expect(weakArtifact.snapshot()).toBe(weakOriginal);

    const strongOriginal = sourceForFitness(1);
    const strongCandidate = sourceForFitness(1.3);
    const strongArtifact = new InMemorySourceArtifact(strongOriginal);

    const strongResult = await recursivelySelfImprove(
      {
        artifact: strongArtifact,
        goal: "increase fitness past threshold",
        codegen: {
          async improve() {
            return { source: strongCandidate };
          }
        },
        evaluator: thresholdEvaluator,
        consciousness: consciousness(0)
      },
      { maxGenerations: 1, budget: 1, minFitnessDelta: 0.2 }
    );

    expect(strongResult.lineage).toHaveLength(2);
    expect(strongResult.lineage.map((entry) => entry.fitness)).toEqual([1, 1.3]);
    expect(strongResult.finalSource).toBe(strongCandidate);
    expect(strongResult.finalFitness).toBe(1.3);
    expect(strongResult.finalConsciousness.generation).toBe(1);
    expect(strongArtifact.snapshot()).toBe(strongCandidate);
  });

});
