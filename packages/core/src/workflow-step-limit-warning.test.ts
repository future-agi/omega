// The warning for a graph with more rounds of steps than maxSupersteps lets one run take. It never changes a result.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import {
  AgentWorkflowRunner,
  type AgentWorkflow,
  type AgentWorkflowNodeKind,
  type AgentWorkflowRunnerOptions,
} from "./workflow.js";

/** s0 -> s1 -> ... with `length` steps, one per superstep; `kinds` replaces the kind of some of them. */
function chain(length: number, kinds: Record<number, AgentWorkflowNodeKind> = {}): AgentWorkflow {
  return {
    id: "chain",
    name: "Chain",
    entryNodeIds: ["s0"],
    outputNodeId: `s${length - 1}`,
    nodes: Array.from({ length }, (_, index) => {
      const kind =
        kinds[index] ?? (index === 0 ? "input" : index === length - 1 ? "output" : "decision");
      return {
        id: `s${index}`,
        kind,
        ...(kind === "wait" ? { config: { resumeKey: `answer${index}` } } : {}),
      };
    }),
    edges: Array.from({ length: length - 1 }, (_, index) => ({
      id: `e${index}`,
      source: `s${index}`,
      target: `s${index + 1}`,
    })),
  };
}

function runner(options: AgentWorkflowRunnerOptions = {}): AgentWorkflowRunner {
  return new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ trace: new InMemoryTraceSink() }),
    ...options,
  });
}

const message = (
  needed: number,
  last: string,
  limit: number,
  first: string,
  budget = "cumulative",
) =>
  `Workflow "chain" takes at least ${needed} supersteps to reach its step "${last}", but maxSupersteps is ${limit}: ` +
  `the run fails when it gets to step "${first}". Set maxSupersteps to ${needed} or more${budget === "cumulative" ? ", plus one for each resume" : ""}.`;

describe("the step limit warning", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  const printed = () =>
    warn.mock.calls
      .filter((call) => (call[1] as { code?: string }).code === "OMEGA_WORKFLOW_STEP_LIMIT")
      .map((call) => call[0]);
  beforeEach(() => {
    delete (globalThis as unknown as Record<symbol, unknown>)[
      Symbol.for("omega.workflowConfigWarned")
    ];
    warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says before the first step that a chain is longer than the default limit, and what to set", async () => {
    let atStart: unknown[] | undefined;
    const failed = await runner({
      onEvent: (event) => {
        if (event.kind === "workflow.step.started") atStart ??= printed();
      },
    }).run(chain(70), { input: "go" });
    expect(atStart).toEqual([message(70, "s69", 64, "s64")]);
    // The step it names is the first one that did not run.
    expect(failed.status).toBe("failed");
    expect(failed.steps.at(-1)!.nodeId).toBe("s63");
    expect(failed.stopReason).toMatchObject({ kind: "step_limit", stepLimit: 64 });

    // The number it gives is enough, and one less is not.
    warn.mockClear();
    expect((await runner({ maxSupersteps: 70 }).run(chain(70), { input: "go" })).status).toBe(
      "succeeded",
    );
    expect(printed()).toEqual([]);
    expect((await runner({ maxSupersteps: 69 }).run(chain(70), { input: "go" })).status).toBe(
      "failed",
    );
    expect(printed()).toEqual([message(70, "s69", 69, "s69")]);
  });

  it("prints once for a run and its resumes, which share a cumulative budget", async () => {
    const workflow = chain(6, { 1: "wait" });
    const first = await runner({ maxSupersteps: 4 }).run(workflow, { input: "go" });
    expect(first.status).toBe("waiting");
    expect(printed()).toHaveLength(1);
    const resume = () =>
      runner({ maxSupersteps: 4 }).resume(
        workflow,
        { input: "go", metadata: { workflowResumes: { answer1: "ok" } } },
        {
          checkpoint: first.checkpoints.at(-1)!,
          previousSteps: first.steps,
          previousCheckpoints: first.checkpoints,
        },
      );
    expect((await resume()).stopReason).toMatchObject({ kind: "step_limit", stepLimit: 4 });
    expect(printed()).toEqual([message(6, "s5", 4, "s4")]);
    // The wait runs again on the resume, so the run needs its six rounds and one more.
    const whole = async (maxSupersteps: number) => {
      const paused = await runner({ maxSupersteps }).run(workflow, { input: "go" });
      return runner({ maxSupersteps }).resume(
        workflow,
        { input: "go", metadata: { workflowResumes: { answer1: "ok" } } },
        { checkpoint: paused.checkpoints.at(-1)!, previousSteps: paused.steps },
      );
    };
    expect((await whole(6)).status).toBe("failed");
    expect((await whole(7)).status).toBe("succeeded");
  });

  it("warns on a resume whose earlier rounds used up the budget", async () => {
    const workflow = chain(6, { 1: "wait" });
    const first = await runner({ maxSupersteps: 6 }).run(workflow, { input: "go" });
    expect(printed()).toEqual([]);
    const resumed = await runner({ maxSupersteps: 5 }).resume(
      workflow,
      { input: "go", metadata: { workflowResumes: { answer1: "ok" } } },
      { checkpoint: first.checkpoints.at(-1)!, previousSteps: first.steps },
    );
    expect(resumed.status).toBe("failed");
    // The resume runs the wait again, in a round of its own.
    const [text] = printed() as string[];
    const needed = Number(/at least (\d+) supersteps/.exec(text!)![1]);
    const enough = await runner({ maxSupersteps: needed }).resume(
      workflow,
      { input: "go", metadata: { workflowResumes: { answer1: "ok" } } },
      { checkpoint: first.checkpoints.at(-1)!, previousSteps: first.steps },
    );
    expect(enough.status).toBe("succeeded");
  });

  it("counts from each run and resume with a per-invocation budget, and not past a step that pauses", async () => {
    const superstepBudget = "per-invocation" as const;
    const paused = await runner({ maxSupersteps: 4, superstepBudget }).run(
      chain(7, { 3: "wait" }),
      {
        input: "go",
      },
    );
    expect(paused.status).toBe("waiting");
    expect(printed()).toEqual([]);
    const failed = await runner({ maxSupersteps: 4, superstepBudget }).run(chain(7), {
      input: "go",
    });
    expect(failed.status).toBe("failed");
    expect(printed()).toEqual([message(7, "s6", 4, "s4", superstepBudget)]);
  });

  it("stays silent for many steps in few rounds, and for a long way with a shorter one beside it", async () => {
    const wide: AgentWorkflow = {
      id: "wide",
      name: "Wide",
      entryNodeIds: ["in"],
      outputNodeId: "out",
      nodes: [
        { id: "in", kind: "input" },
        ...Array.from({ length: 100 }, (_, index) => ({
          id: `w${index}`,
          kind: "decision" as const,
        })),
        { id: "out", kind: "output" },
      ],
      edges: Array.from({ length: 100 }, (_, index) => [
        { id: `a${index}`, source: "in", target: `w${index}` },
        { id: `b${index}`, source: `w${index}`, target: "out" },
      ]).flat(),
    };
    expect((await runner().run(wide, { input: "go" })).status).toBe("succeeded");
    // s3 is one round from the start by the short edge, so the way through s1 and s2 is no proof of a run past the limit.
    const long = chain(5);
    const short = {
      ...long,
      edges: [...long.edges, { id: "short", source: "s0", target: "s3" }],
    };
    await runner({ maxSupersteps: 3 }).run(short, { input: "go" });
    expect(printed()).toEqual([]);
  });
});
