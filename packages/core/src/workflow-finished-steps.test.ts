// The finished steps in a run's checkpoints (workflow-finished-steps.ts): copied once for the run, and to a reader a copy for each checkpoint.
import { describe, expect, it } from "vitest";
import {
  agentWorkflowStreamEventToJson,
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  inputStep,
  InMemoryTraceSink,
  outputStep,
  subworkflowStep,
  tool,
  toolStep,
  waitStep,
  workflowEdge,
  workflowLoopEdge,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStepResult,
  type JsonObject,
} from "./index.js";
import {
  forTemplates,
  ownState,
  readState,
  stepReplaced,
  superstepsOf,
  withFinishedSteps,
  withStepsRead,
} from "./workflow-finished-steps.js";

const step = (superstep: number, output: string = String(superstep)): AgentWorkflowStepResult => ({
  nodeId: `n${superstep}`,
  kind: "tool",
  status: "succeeded",
  superstep,
  startedAt: "",
  endedAt: "",
  input: {},
  output,
});
const copy = (item: AgentWorkflowStepResult): JsonObject => ({
  nodeId: item.nodeId,
  superstep: item.superstep,
  output: item.output as string,
});
const nodes = (state: JsonObject) =>
  (state.steps as readonly JsonObject[]).map(({ nodeId }) => nodeId);

describe("a checkpoint's finished steps", () => {
  it("are the ones up to it, in the place they always had, of copies made once", () => {
    const run = {},
      steps: AgentWorkflowStepResult[] = [],
      states: JsonObject[] = [];
    let copies = 0;
    for (let at = 0; at < 50; at += 1) {
      steps.push(step(at));
      states.push(
        withFinishedSteps({ input: "go", steps: [], loops: [] }, run, steps, (item) => {
          copies += 1;
          return copy(item);
        }),
      );
    }
    expect(copies).toBe(50);
    states.forEach((state, at) =>
      expect(nodes(state)).toEqual(steps.slice(0, at + 1).map(({ nodeId }) => nodeId)),
    );
    expect(Object.keys(states[0]!)).toEqual(["input", "steps", "loops"]);
    expect(JSON.stringify(states[0])).toBe(
      '{"input":"go","steps":[{"nodeId":"n0","superstep":0,"output":"0"}],"loops":[]}',
    );
    const third = (at: number) => (states[at]!.steps as Record<string, unknown>[])[3]!;
    expect([third(9), third(9)]).toEqual([third(40), third(40)]);
    expect(states[9]!.steps).toBe(states[9]!.steps);
    third(9).output = "written over";
    expect([third(9).output, third(8).output, third(40).output]).toEqual([
      "written over",
      "3",
      "3",
    ]);
    expect(Object.getOwnPropertyDescriptor(states[9], "steps")).toMatchObject({
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });

  it("stay as they were when a step is taken back, replaced or changed later", () => {
    const run = {},
      waiting = step(1, "waits"),
      steps = [step(0), waiting],
      before = withFinishedSteps({ steps: [] }, run, steps, copy);
    steps[0]!.output = "changed by its owner";
    steps.splice(1);
    steps.push(step(1, "answered"));
    const after = withFinishedSteps({ steps: [] }, run, steps, copy);
    steps[0] = { ...steps[0]!, output: "again" };
    stepReplaced(steps);
    steps.push(step(2));
    const last = withFinishedSteps({ steps: [] }, run, steps, copy);
    const outputs = (state: JsonObject) =>
      (state.steps as JsonObject[]).map(({ output }) => output);
    expect([outputs(before), outputs(after), outputs(last)]).toEqual([
      ["0", "waits"],
      ["0", "answered"],
      ["again", "answered", "2"],
    ]);
  });

  it("are read from a state that somebody froze first, and cannot be written over there", () => {
    const state = Object.freeze(
      withFinishedSteps({ input: "go", steps: [] }, {}, [step(0), step(1)], copy),
    );
    expect(nodes(state)).toEqual(["n0", "n1"]);
    expect(state.steps).toBe(state.steps);
    expect(nodes(readState(state))).toEqual(["n0", "n1"]);
    expect(() => {
      state.steps = [];
    }).toThrow(TypeError);
  });

  it("can be cloned, written over, and read without staying with the checkpoint", () => {
    const run = {},
      steps = [step(0)],
      make = () => withFinishedSteps({ input: 1, steps: [] }, run, steps, copy);
    expect(structuredClone(make())).toEqual({ input: 1, steps: [copy(step(0))] });
    expect({ ...make() }.steps).toEqual([copy(step(0))]);
    const written = make();
    written.steps = [];
    expect(written).toEqual({ input: 1, steps: [] });
    const unread = make(),
      plain = readState(unread),
      handedOn = ownState(unread);
    expect(Object.getOwnPropertyDescriptor(plain, "steps")?.value).toEqual([copy(step(0))]);
    expect(Object.getOwnPropertyDescriptor(unread, "steps")?.get).toBeTypeOf("function");
    expect([readState(plain), ownState(plain)]).toEqual([plain, plain]);
    expect(handedOn).toEqual(plain);
    expect((handedOn.steps as JsonObject[])[0]).not.toBe((plain.steps as JsonObject[])[0]);
    // A template's root is read by the engine alone: no copies.
    expect((forTemplates(make()).steps as JsonObject[])[0]).toBe((plain.steps as JsonObject[])[0]);
  });

  it("are plain data in a returned run, unless it is too long for that", () => {
    const run = {},
      steps: AgentWorkflowStepResult[] = [],
      checkpoints: AgentWorkflowCheckpoint[] = [];
    const isPlain = () =>
      checkpoints.every(({ state }) =>
        Object.hasOwn(Object.getOwnPropertyDescriptor(state, "steps")!, "value"),
      );
    const grow = (to: number) => {
      while (steps.length < to) {
        steps.push(step(steps.length));
        checkpoints.push({
          state: withFinishedSteps({ steps: [] }, run, steps, copy),
        } as unknown as AgentWorkflowCheckpoint);
      }
    };
    grow(400);
    expect(withStepsRead(checkpoints)).toBe(checkpoints);
    expect(isPlain()).toBe(true);
    checkpoints.length = 0;
    steps.length = 0;
    grow(1_000);
    withStepsRead(checkpoints);
    expect(isPlain()).toBe(false);
    expect(nodes(checkpoints[899]!.state)).toHaveLength(900);
  });

  it("are counted past the most arguments a call takes", () => {
    expect(superstepsOf(Array.from({ length: 200_000 }, (_, at) => step(at)))).toBe(200_000);
    expect(superstepsOf([])).toBe(0);
  });
});

describe("a workflow run", () => {
  const read = tool({
    name: "read",
    description: "Reads.",
    inputSchema: { type: "object", additionalProperties: true } as const,
    execute: async () => ({ page: ++page }),
  });
  let page = 0;

  it("gives each event, each checkpoint and the result the same steps as before", async () => {
    page = 0;
    const { workflow } = defineWorkflow({
      id: "loop",
      name: "Loop",
      steps: [
        inputStep("in"),
        toolStep("read", read, {
          input: { last: "{{nodes.read.content.page}}", first: "{{steps.0.nodeId}}" },
        }),
        outputStep("out"),
      ],
      edges: [
        workflowEdge("in", "read"),
        workflowLoopEdge("read", "read", {
          id: "again",
          until: { path: "output.content.page", equals: 40 },
          maxPasses: 100,
        }),
        workflowEdge("read", "out", { kind: "fallback" }),
      ],
    });
    const texts: string[] = [];
    const run = await createOmega({ tools: [read], trace: new InMemoryTraceSink() }).runWorkflow(
      workflow,
      { input: "go" },
      {
        maxSupersteps: 200,
        onEvent: (event) => {
          if (event.checkpoint !== undefined)
            texts.push(
              JSON.stringify(
                (agentWorkflowStreamEventToJson(event, true) as { checkpoint: JsonObject })
                  .checkpoint,
              ),
            );
        },
      },
    );
    expect([run.status, run.steps.length, run.supersteps, run.checkpoints.length]).toEqual([
      "succeeded",
      42,
      42,
      43,
    ]);
    expect(run.checkpoints.map((checkpoint) => JSON.stringify(checkpoint))).toEqual(texts);
    expect(run.steps[5]!.input).toMatchObject({ last: 4, first: "in" });
  });

  for (const what of ["writes into", "freezes"])
    it(`goes on as before when a listener ${what} what it gets`, async () => {
      page = 0;
      const { workflow } = defineWorkflow({
        id: "listened",
        name: "Listened",
        steps: [
          inputStep("in"),
          toolStep("first", read, { input: {} }),
          toolStep("second", read, { input: { seen: "{{steps.1.output}}" } }),
          toolStep("third", read, { input: { seen: "{{steps.1.output}}", all: "{{steps}}" } }),
          outputStep("out"),
        ],
      });
      const freeze = (value: unknown): void => {
        if (typeof value !== "object" || value === null || Object.isFrozen(value)) return;
        Object.freeze(value);
        for (const part of Object.values(value)) freeze(part);
      };
      const play = async (listen: (checkpoint: AgentWorkflowCheckpoint) => void) => {
        page = 0;
        const app = createOmega({ tools: [read], trace: new InMemoryTraceSink() });
        return app.runWorkflow(workflow, "go", {
          onEvent: ({ checkpoint }) => {
            if (checkpoint !== undefined) listen(checkpoint);
          },
        });
      };
      const plain = await play(() => undefined);
      const run = await play((checkpoint) => {
        if (what === "freezes") return freeze(checkpoint);
        for (const done of checkpoint.state.steps as Record<string, unknown>[]) done.output = "***";
      });
      const inputs = ({ status, steps }: typeof run) => [
        status,
        steps.map(({ input, output }) => ({ input, output })),
      ];
      const timeless = (value: unknown) =>
        JSON.stringify(value).replace(
          /tool_call_[0-9a-f-]{36}|"(?:startedAt|endedAt|durationMs)":(?:"[^"]*"|[\d.]+)/gu,
          "",
        );
      expect(timeless(inputs(run))).toBe(timeless(inputs(plain)));
    });

  for (const order of [
    ["nested", "gate", "side"],
    ["gate", "nested", "side"],
    ["side", "nested", "gate"],
  ])
    for (const how of ["saved", "live"])
      it(`has the steps of a round that was finished after a stop inside a child: ${order.join(", ")}, ${how}`, async () => {
        const effect = tool({
          name: "effect",
          description: "Answers.",
          inputSchema: { type: "object", additionalProperties: true } as const,
          execute: async () => "done",
        });
        const child = defineWorkflow({
          id: "child",
          name: "Child",
          outputNodeId: "effect",
          steps: [inputStep("start"), toolStep("effect", effect)],
          edges: [workflowEdge("start", "effect")],
        });
        const beside = {
          nested: subworkflowStep("nested", child, { input: "{{input}}" }),
          gate: waitStep("gate", { resumeKey: "ok" }),
          side: toolStep("side", effect),
        };
        const flow = defineWorkflow({
          id: "parent",
          name: "Parent",
          steps: [
            inputStep("begin"),
            ...order.map((id) => beside[id as keyof typeof beside]),
            outputStep("out"),
          ],
          edges: order.flatMap((id) => [workflowEdge("begin", id), workflowEdge(id, "out")]),
        });
        const app = createOmega({ tools: [effect], autoTracing: false });
        const runner = new AgentWorkflowRunner({
          runtime: app.runtime,
          breakpoints: { before: ["nested:effect"] },
        });
        let run = await runner.run(flow.workflow, { input: "go" });
        const said = (steps: unknown) =>
          (steps as readonly AgentWorkflowStepResult[]).map(
            ({ nodeId, status }) => `${nodeId} ${status}`,
          );
        for (const metadata of [{}, { workflowResumes: { ok: "yes" } }]) {
          expect(run.status).toBe("waiting");
          const last = run.checkpoints.at(-1)!;
          const checkpoint =
            how === "live" ? last : (JSON.parse(JSON.stringify(last)) as AgentWorkflowCheckpoint);
          run = await runner.resume(flow.workflow, { input: "go", metadata }, { checkpoint });
          expect(said(run.checkpoints.at(-1)!.state.steps)).toEqual(said(run.steps));
          expect(said(run.steps)).toContain("nested succeeded");
        }
        expect(run.status).toBe("succeeded");
      });

  it("goes on from a checkpoint with the steps it holds, and leaves the earlier run's as they are", async () => {
    page = 0;
    const { workflow } = defineWorkflow({
      id: "waits",
      name: "Waits",
      steps: [
        inputStep("in"),
        toolStep("read", read, { input: {} }),
        waitStep("ask", { resumeKey: "ok" }),
        outputStep("out"),
      ],
    });
    const app = createOmega({ tools: [read], trace: new InMemoryTraceSink() });
    const first = await app.runWorkflow(workflow, "go");
    expect(first.status).toBe("waiting");
    const before = JSON.stringify(first.checkpoints);
    const second = await app.resumeWorkflow(workflow, "go", {
      checkpoint: first.checkpoints.at(-1)!,
      metadata: { workflowResumes: { ok: "yes" } },
    });
    expect([
      second.status,
      second.steps.map(({ nodeId, status }) => `${nodeId} ${status}`),
    ]).toEqual([
      "succeeded",
      ["in succeeded", "read succeeded", "ask waiting", "ask succeeded", "out succeeded"],
    ]);
    expect(JSON.stringify(first.checkpoints)).toBe(before);
  });
});
