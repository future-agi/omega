// Warnings for a workflow that runs but reads nothing where its author meant a value. They never change a result.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "./framework.js";
import type { AgentWorkflowCondition } from "./workflow.js";
import { validateAgentWorkflow } from "./workflow-validation.js";

const app = createOmega();
const quote = tool({
  name: "quote",
  description: "Price an order.",
  inputSchema: {},
  execute: () => ({ id: "q1", amount: 10 }),
});

/** quote -> note, whose `text` argument is the given template; `text` keeps what the tool got. */
function order(text: string) {
  const got: unknown[] = [];
  const note = tool({
    name: "note",
    description: "Keep a note.",
    inputSchema: { type: "object" },
    execute: (args: unknown) => {
      got.push(args);
      return { ok: true };
    },
  });
  return {
    got,
    workflow: defineWorkflow({
      id: "order",
      name: "Order",
      steps: [
        inputStep(),
        toolStep("quote", quote, { arguments: {} }),
        toolStep("note", note, { arguments: { lines: [{ text }] } }),
      ],
    }),
  };
}

describe("workflow path warnings", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  /** What was printed, without the tool journal warning, which the first run of a process prints. */
  const printed = () =>
    warn.mock.calls
      .map((call) => [(call[1] as { code: string }).code, call[0]])
      .filter(([code]) => code !== "OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT");
  beforeEach(() => {
    delete (globalThis as unknown as Record<symbol, unknown>)[
      Symbol.for("omega.workflowConfigWarned")
    ];
    warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names a step a template reads that the workflow does not have, once, and the run goes on as before", async () => {
    const { got, workflow } = order("order {{nodes.qoute.content.id}}.");
    expect(
      validateAgentWorkflow(workflow.workflow).filter(
        (issue) => issue.code === "template_unknown_step",
      ),
    ).toEqual([
      {
        severity: "warning",
        path: "$.nodes[2].config.arguments",
        nodeId: "note",
        code: "template_unknown_step",
        message:
          '"nodes.qoute.content.id" names the step "qoute", which this workflow does not have, so it has no value.',
      },
    ]);
    for (let run = 0; run < 2; run += 1)
      expect((await app.runWorkflow(workflow, {})).status).toBe("succeeded");
    expect(got).toMatchObject([{ lines: [{ text: "order ." }] }, { lines: [{ text: "order ." }] }]);
    expect(printed()).toEqual([
      [
        "OMEGA_WORKFLOW_UNKNOWN_STEP",
        'Workflow step "note": "nodes.qoute.content.id" names the step "qoute", which this workflow does not have, so it has no value.',
      ],
    ]);
  });

  it("names the path to use when a template forgets content", async () => {
    const { got, workflow } = order("{{nodes.quote.id}}");
    expect((await app.runWorkflow(workflow, {})).status).toBe("succeeded");
    expect(JSON.stringify(got)).toContain("tool_call_");
    expect(printed()).toEqual([
      [
        "OMEGA_WORKFLOW_PATH_WITHOUT_CONTENT",
        'The workflow path "nodes.quote.id" does not read what the step returned. Use "nodes.quote.content.id".',
      ],
    ]);
  });

  it("names the path to use when a condition forgets content", async () => {
    const branch = (condition: AgentWorkflowCondition) =>
      defineWorkflow({
        id: "gate",
        name: "Gate",
        steps: [inputStep(), toolStep("quote", quote, { arguments: {} }), outputStep("done")],
        edges: [
          { id: "a", source: "input", target: "quote" },
          { id: "b", source: "quote", target: "done", condition },
        ],
      });
    const wrong = await app.runWorkflow(branch({ path: "output.amount", equals: 10 }), {});
    expect([wrong.status, wrong.output]).toEqual(["succeeded", null]);
    expect(printed()).toEqual([
      [
        "OMEGA_WORKFLOW_PATH_WITHOUT_CONTENT",
        'The workflow path "output.amount" does not read what the step returned. Use "output.content.amount".',
      ],
    ]);
    warn.mockClear();
    expect(
      (await app.runWorkflow(branch({ path: "output.content.amount", equals: 10 }), {})).output,
    ).toMatchObject({ content: { amount: 10 } });
    expect(printed()).toEqual([]);
  });

  it("names the path to use when a template inside a longer text forgets content", async () => {
    const { got, workflow } = order("Quote: {{nodes.quote.amount}} USD");
    await app.runWorkflow(workflow, {});
    expect(got).toMatchObject([{ lines: [{ text: "Quote:  USD" }] }]);
    expect(printed()).toEqual([
      [
        "OMEGA_WORKFLOW_PATH_WITHOUT_CONTENT",
        'The workflow path "nodes.quote.amount" does not read what the step returned. Use "nodes.quote.content.amount".',
      ],
    ]);
  });

  it.each([
    ["ok", { path: "output.ok", equals: true }, { ok: false }],
    ["error", { path: "output.error", exists: false }, { data: 1, error: null }],
  ])(
    "stays silent for output.%s, which says how the call went, also when the tool returns one",
    async (_field, condition, returned) => {
      const check = tool({
        name: "check",
        description: "Check an order.",
        inputSchema: {},
        execute: () => returned,
      });
      const workflow = defineWorkflow({
        id: "gate",
        name: "Gate",
        steps: [inputStep(), toolStep("check", check, { arguments: {} }), outputStep("done")],
        edges: [
          { id: "a", source: "input", target: "check" },
          {
            id: "b",
            source: "check",
            target: "done",
            condition,
          },
        ],
      });
      const run = await app.runWorkflow(workflow, {});
      expect(run.steps.map((step) => step.nodeId)).toEqual(["input", "check", "done"]);
      expect(run.output).toMatchObject({ content: returned });
      expect(printed()).toEqual([]);
    },
  );

  it("says why a step with a dot in its id has no value in a template", async () => {
    const got: unknown[] = [];
    const note = tool({
      name: "note",
      description: "Keep a note.",
      inputSchema: { text: "string" },
      execute: (args: unknown) => {
        got.push(args);
        return { ok: true };
      },
    });
    const workflow = defineWorkflow({
      id: "dots",
      name: "Dots",
      steps: [
        inputStep(),
        toolStep("get.quote", quote, { arguments: {} }),
        toolStep("note", note, { arguments: { text: "Quote: {{ nodes.get.quote.content.id }}" } }),
      ],
    });
    expect((await app.runWorkflow(workflow, {})).status).toBe("succeeded");
    expect(got).toMatchObject([{ text: "Quote: " }]);
    expect(printed()).toEqual([
      [
        "OMEGA_WORKFLOW_UNKNOWN_STEP",
        'Workflow step "note": "nodes.get.quote.content.id" has no value: a template cannot read the step "get.quote", because its id has a dot in it.',
      ],
    ]);
  });

  it("does not throw for arguments that hold themselves or are nested very deep: the run ends failed, as before", async () => {
    const self: Record<string, unknown> = {};
    self.self = self;
    let deep: unknown = "x";
    for (let i = 0; i < 15_000; i += 1) deep = [deep];
    for (const value of [self, deep]) {
      const workflow = defineWorkflow({
        id: "odd",
        name: "Odd",
        steps: [inputStep(), toolStep("quote", quote, { arguments: { value } as never })],
      });
      expect(validateAgentWorkflow(workflow.workflow)).toEqual([]);
      expect(await app.runWorkflow(workflow, {})).toMatchObject({
        status: "failed",
        output: { error: "Maximum call stack size exceeded" },
      });
    }
  });

  it.each([
    [
      "a getter",
      {
        get id() {
          throw new Error("not loaded");
        },
      },
    ],
    [
      "a proxy",
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error("not loaded");
          },
        },
      ),
    ],
  ])(
    "does not throw for %s that throws in the arguments: the run ends failed, as before",
    async (_name, value) => {
      const workflow = defineWorkflow({
        id: "odd",
        name: "Odd",
        steps: [
          inputStep(),
          toolStep("quote", quote, { arguments: { value, text: "{{nodes.qoute.id}}" } as never }),
        ],
      });
      expect(validateAgentWorkflow(workflow.workflow)).toMatchObject([
        { code: "template_unknown_step" },
      ]);
      expect(await app.runWorkflow(workflow, {})).toMatchObject({
        status: "failed",
        output: { error: "not loaded" },
      });
    },
  );

  it.each([
    ["one step", 1, 300_000],
    ["many steps", 200, 1_000],
  ])(
    "lists at most a thousand unknown steps, however many the arguments of %s name",
    (_name, steps, names) => {
      const workflow = defineWorkflow({
        id: "many",
        name: "Many",
        steps: [
          inputStep(),
          ...Array.from({ length: steps }, (_, step) =>
            toolStep(`quote-${step}`, quote, {
              arguments: {
                text: Array.from({ length: names }, (_, i) => `{{nodes.n${step}-${i}.id}}`).join(),
              } as never,
            }),
          ),
        ],
      });
      expect(validateAgentWorkflow(workflow.workflow)).toHaveLength(1_000);
    },
  );

  it("reads past a long list of numbers at once", () => {
    const list = Array.from({ length: 2_000_000 }, (_, i) => i + 0.5);
    const start = performance.now();
    const workflow = defineWorkflow({
      id: "numbers",
      name: "Numbers",
      steps: [inputStep(), toolStep("quote", quote, { arguments: { list } as never })],
    });
    validateAgentWorkflow(workflow.workflow);
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it.each([
    ["a long run of spaces after an open brace pair", `{{${" ".repeat(2_000)}`],
    ["many open brace pairs", "{{".repeat(30_000)],
  ])("checks a text with %s at once", (_name, text) => {
    const { workflow } = order(text);
    const start = performance.now();
    validateAgentWorkflow(workflow.workflow);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("says that attempts above ten are cut to ten", async () => {
    let calls = 0;
    const flaky = tool({
      name: "flaky",
      description: "Fails.",
      inputSchema: {},
      execute: () => {
        calls += 1;
        throw new Error("down");
      },
    });
    const workflow = defineWorkflow({
      id: "retry",
      name: "Retry",
      steps: [inputStep(), toolStep("flaky", flaky, { arguments: {}, retry: { maxAttempts: 20 } })],
    });
    expect((await app.runWorkflow(workflow, {})).status).toBe("failed");
    expect(calls).toBe(10);
    expect(printed()).toEqual([
      [
        "OMEGA_WORKFLOW_ATTEMPTS_CAPPED",
        'Workflow step "flaky": retry.maxAttempts is 20, but a step gets at most 10 attempts.',
      ],
    ]);
  });

  it("stays silent about an attempt count that is no number", () => {
    const workflow = defineWorkflow({
      id: "retry",
      name: "Retry",
      steps: [
        inputStep(),
        toolStep("quote", quote, { arguments: {}, retry: { maxAttempts: Number.NaN } }),
      ],
    });
    expect(
      validateAgentWorkflow(workflow.workflow).filter((issue) => issue.code !== undefined),
    ).toEqual([]);
  });

  it("stays silent for paths that are right, for a value that may be absent, and for ten attempts", async () => {
    const { workflow } = order(
      "{{nodes.quote.content.id}} {{input.note}} {{nodes.quote.ok}} {{nodes.quote.nothing}} {{state.x}} {{nodes}}",
    );
    expect(
      validateAgentWorkflow(workflow.workflow).filter((issue) => issue.code !== undefined),
    ).toEqual([]);
    expect((await app.runWorkflow(workflow, {})).status).toBe("succeeded");
    expect(printed()).toEqual([]);
  });
});
