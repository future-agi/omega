import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput } from "./workflow.js";
import { OmegaRuntime } from "./runtime.js";
import * as scheduling from "./workflow-scheduling.js";
import * as frontier from "./workflow-frontier.js";
import { ProviderRegistry } from "./models.js";
import { functionModel } from "./testing/scripted-model.js";

// Deep-frozen admission (main ruling after review #2846): only frozen data-only definitions get the frontier.
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (Object.hasOwn(descriptor, "value")) deepFreeze(descriptor.value);
    }
    Object.freeze(value);
  }
  return value;
}

// Deterministic fixtures, not model/provider benchmarks. Constants cannot emit Commands.
function graph(ids: string[], pairs: [string, string][], entries?: string[]): AgentWorkflow {
  return deepFreeze({
    id: "frontier", name: "frontier",
    ...(entries === undefined ? {} : { entryNodeIds: entries }),
    nodes: ids.map((id) => ({ id, kind: "decision", config: { input: 1 } })),
    edges: pairs.map(([source, target], index) => ({ id: `e${index}`, source, target }))
  });
}

function chain(size: number): AgentWorkflow {
  const ids = Array.from({ length: size }, (_, index) => `n${index}`);
  return graph(ids, ids.slice(1).map((id, index) => [ids[index]!, id]));
}

function layered(depth: number, width: number): AgentWorkflow {
  const layers = Array.from({ length: depth }, (_, layer) => Array.from({ length: width }, (_, column) => `n${layer}-${column}`));
  return graph(layers.flat(), layers.slice(1).flatMap((layer, index) => layers[index]!.flatMap((source) => layer.map((target): [string, string] => [source, target]))));
}

// A semantically inert condition forces the general scheduler without a production flag.
function fullScan(workflow: AgentWorkflow): AgentWorkflow {
  return { ...workflow, edges: workflow.edges.map((edge) => ({ ...edge, condition: { exists: true } })) };
}

function runner() {
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime(), maxSupersteps: 256 });
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !["id", "createdAt", "startedAt", "endedAt", "traceId", "runtimeRunId", "runtimeTraceId", "sessionId"].includes(key)).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

function comparable(run: AgentWorkflowRunOutput) {
  return normalize({ status: run.status, output: run.output, supersteps: run.supersteps, steps: run.steps, checkpoints: run.checkpoints });
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// Instrument the internal candidate iterator, not a public metrics/runner option.
function countCandidates() {
  let visits = 0;
  const create = frontier.createWorkflowFrontier;
  vi.spyOn(frontier, "createWorkflowFrontier").mockImplementation((...args) => {
    const pending = create(...args);
    expect(pending).toBeDefined();
    const take = pending!.take.bind(pending);
    vi.spyOn(pending!, "take").mockImplementation(() => {
      const candidates = take();
      visits += candidates.length;
      return candidates;
    });
    return pending;
  });
  return () => visits;
}

afterEach(() => vi.restoreAllMocks());

describe("static workflow pending-target frontier", () => {
  it.each([12, 24, 48])("bounds chain readiness visits by nodes plus edges (size %i)", async (size) => {
    const workflow = chain(size);
    const candidates = countCandidates();
    const ready = vi.spyOn(scheduling, "nodeIsReady");
    const run = await runner().run(workflow, { input: 1 });
    expect(run.status).toBe("succeeded");
    expect(run.steps).toHaveLength(size);
    expect(candidates()).toBe(size - 1);
    expect(ready.mock.calls.length).toBeLessThanOrEqual(workflow.nodes.length + workflow.edges.length);
  });

  it.each([8, 16, 24])("bounds layered readiness visits by nodes plus edges (depth %i)", async (depth) => {
    const workflow = layered(depth, 3);
    const candidates = countCandidates();
    const ready = vi.spyOn(scheduling, "nodeIsReady");
    const run = await runner().run(workflow, { input: 1 });
    expect(run.status).toBe("succeeded");
    expect(run.steps).toHaveLength(workflow.nodes.length);
    expect(candidates()).toBe(workflow.nodes.length - 3);
    expect(ready.mock.calls.length).toBeLessThanOrEqual(workflow.nodes.length + workflow.edges.length);
  });

  it("does not revisit a pending high-fan-in join on each chain barrier", async () => {
    const base = chain(48);
    const workflow: AgentWorkflow = deepFreeze({
      ...base,
      nodes: [...base.nodes, { id: "join", kind: "decision", config: { input: 1 } }],
      edges: [...base.edges, ...base.nodes.map((node, index) => ({ id: `j${index}`, source: node.id, target: "join" }))]
    });
    const ready = vi.spyOn(scheduling, "nodeIsReady");
    const run = await runner().run(workflow, { input: 1 });
    expect(run.steps.at(-1)?.nodeId).toBe("join");
    expect(ready.mock.calls.filter(([id]) => id === "join")).toHaveLength(1);
    expect(ready.mock.calls.length).toBeLessThanOrEqual(workflow.nodes.length + workflow.edges.length);
  });

  const fixtures: [string, AgentWorkflow][] = [
    ["chain", chain(7)],
    ["fanout", graph(["root", "c", "b", "a"], [["root", "a"], ["root", "b"], ["root", "c"]])],
    ["diamond", graph(["root", "right", "left", "join"], [["root", "left"], ["root", "right"], ["left", "join"], ["right", "join"]])],
    ["layered", layered(4, 3)],
    ["pending multi-parent join", graph(["root", "join", "a", "b", "c"], [["root", "join"], ["root", "a"], ["a", "b"], ["b", "c"], ["c", "join"]])],
    ["explicit internal entry", graph(["root", "join", "a", "b"], [["root", "a"], ["a", "b"], ["b", "join"]], ["root", "a"])]
  ];
  it.each(fixtures)("matches exact full-scan checkpoints and resumes every boundary: %s", async (_name, workflow) => {
    const reference = fullScan(workflow);
    const actual = await runner().run(workflow, { input: 1 });
    const expected = await runner().run(reference, { input: 1 });
    expect(actual.status).toBe("succeeded");
    expect(crossGraph(actual, workflow)).toEqual(crossGraph(expected, reference));
    // review #3765 (P2): resume a deep-frozen copy, so the optimized path is really exercised on resume.
    const create = vi.spyOn(frontier, "createWorkflowFrontier");
    for (const [index, checkpoint] of actual.checkpoints.entries()) {
      const resumed = await runner().resume(deepFreeze(copy(workflow)), { input: 1 }, { checkpoint: copy(checkpoint) });
      const control = await runner().resume(copy(reference), { input: 1 }, { checkpoint: copy(expected.checkpoints[index]!) });
      expect(crossGraph(resumed, workflow)).toEqual(crossGraph(control, reference));
      if (checkpoint.phase === "after_superstep") {
        expect(resumed.steps.map((step) => [step.nodeId, step.superstep])).toEqual(actual.steps.map((step) => [step.nodeId, step.superstep]));
      }
    }
    expect(create.mock.results.some((result) => result.value !== undefined)).toBe(true);
    create.mockRestore();
  });

  it("keeps the general scan for a mutable definition whose callback turns a constant into a routing command", async () => {
    async function run() {
      const config = { input: 1 as number | { omegaCommand: { goto: string } } };
      const base = graph(["root", "live", "dead", "join"], [["root", "live"], ["root", "dead"], ["live", "join"], ["dead", "join"]]);
      const workflow: AgentWorkflow = { ...base, nodes: base.nodes.map((node) => node.id === "root" ? { ...node, config } : node) };
      return new AgentWorkflowRunner({
        runtime: new OmegaRuntime(),
        onEvent: (event) => {
          if (event.kind === "workflow.started") config.input = { omegaCommand: { goto: "live" } };
        }
      }).run(workflow, { input: 1 });
    }
    const create = vi.spyOn(frontier, "createWorkflowFrontier");
    const actual = await run();
    expect(create.mock.results[0]?.value).toBeUndefined();
    create.mockReturnValue(undefined);
    const expected = await run();
    expect(expected.steps.map((step) => step.nodeId)).toEqual(["root", "live", "join"]);
    expect(comparable(actual)).toEqual(comparable(expected));
  });

  // review #2795 (P2): a callback can re-route a taken edge's caller-owned endpoints; a frontier candidate the
  // general readiness rule rejects must not be dropped.
  it("keeps the general scan when a callback re-routes a taken edge of a mutable definition, so no candidate is dropped", async () => {
    async function run() {
      const workflow = copy(graph(["a", "b", "c", "d"], [["a", "c"], ["b", "d"]]));
      return new AgentWorkflowRunner({
        runtime: new OmegaRuntime(),
        onEvent: (event) => {
          if (event.kind === "workflow.step.finished" && event.nodeId === "a") (workflow.edges[0] as { source: string }).source = "d";
        }
      }).run(workflow, { input: 1 });
    }
    const create = vi.spyOn(frontier, "createWorkflowFrontier");
    const actual = await run();
    expect(create.mock.results[0]?.value).toBeUndefined();
    create.mockReturnValue(undefined);
    const expected = await run();
    expect(expected.steps.map((step) => step.nodeId)).toEqual(["a", "b", "d", "c"]);
    expect(comparable(actual)).toEqual(comparable(expected));
  });

  // review #2846 (P2 #1): a strict-subset candidate set need not contain a rejected node. A mutable definition re-routed
  // by a callback must schedule exactly as the general scan does.
  it.each(["re-sourced unmatched edge", "re-targeted taken edge"] as const)("matches the general scan when a callback mutates a definition: %s", async (variant) => {
    async function run(disabled: boolean) {
      const workflow = variant === "re-sourced unmatched edge"
        ? copy(graph(["a", "b", "c"], [["a", "b"], ["a", "c"], ["b", "c"]]))
        : { ...copy(graph(["a", "b", "c", "d"], [["a", "c"], ["b", "d"]])), outputNodeId: "c" };
      if (variant === "re-targeted taken edge") (workflow.nodes[2] as { config: { input: number } }).config.input = 7;
      const create = vi.spyOn(frontier, "createWorkflowFrontier");
      if (disabled) create.mockReturnValue(undefined);
      const result = await new AgentWorkflowRunner({
        runtime: new OmegaRuntime(),
        onEvent: (event) => {
          if (event.kind !== "workflow.step.finished" || event.nodeId !== "a") return;
          if (variant === "re-sourced unmatched edge") (workflow.edges[2] as { source: string }).source = "a";
          else (workflow.edges[0] as { target: string }).target = "d";
        }
      }).run(workflow, { input: 1 });
      create.mockRestore();
      return result;
    }
    const actual = await run(false);
    const expected = await run(true);
    expect(actual.checkpoints.filter((item) => item.phase === "after_superstep").map((item) => item.nextNodeIds))
      .toEqual(expected.checkpoints.filter((item) => item.phase === "after_superstep").map((item) => item.nextNodeIds));
    expect(comparable(actual)).toEqual(comparable(expected));
  });

  // review #2846 (P2 #2): no speculative input materialization before a deopt; a ready node's input is read once.
  it("reads a re-routed join's input once, as the general scan does", async () => {
    let reads = 0;
    const workflow = copy(graph(["a", "b", "c", "d"], [["a", "c"], ["b", "d"]]));
    const run = await new AgentWorkflowRunner({
      runtime: new OmegaRuntime(),
      onEvent: (event) => {
        if (event.kind !== "workflow.step.finished" || event.nodeId !== "a") return;
        (workflow.edges[0] as { source: string }).source = "d";
        Object.defineProperty((workflow.nodes[3] as { config: object }).config, "joinInput", { configurable: true, enumerable: false, get() {
          reads += 1;
          if (reads > 1) throw new Error("joinInput read twice");
          return undefined;
        } });
      }
    }).run(workflow, { input: 1 });
    expect(run.status).toBe("succeeded");
    expect(reads).toBe(1);
  });

  // review #3764 (P2): a frozen list with its own iteration methods could enumerate differently from the legacy
  // for...of scan, so only plain arrays (Array.prototype, index keys plus length) are admitted.
  it.each(["own iterator", "own map", "own every", "foreign prototype"] as const)("refuses frozen node or edge lists with %s", (variant) => {
    const base = copy(chain(3));
    const nodes = base.nodes as unknown as unknown[];
    if (variant === "own iterator") Object.defineProperty(nodes, Symbol.iterator, { value: function* () { yield* [...Array.prototype.values.call(nodes)].reverse(); } });
    if (variant === "own map") Object.defineProperty(nodes, "map", { value: () => [] });
    if (variant === "own every") Object.defineProperty(base.edges, "every", { value: () => true });
    if (variant === "foreign prototype") Object.setPrototypeOf(nodes, Object.create(Array.prototype));
    expect(frontier.createWorkflowFrontier(deepFreeze(base), new Set(), new Set(), new Set())).toBeUndefined();
  });

  // review #3765 (P2): an ADMITTED (deep-frozen) definition that deopts at a barrier materializes each ready node's
  // input once. Inherited conditions make routing non-exhaustive (a frontier candidate fails readiness).
  it("reads a join input once when an admitted frozen definition deopts", async () => {
    let reads = 0;
    const base = copy(graph(["root", "live", "dead", "join"], [["root", "live"], ["root", "dead"], ["live", "join"], ["dead", "join"]]));
    (base.nodes[2] as { config: { input: number } }).config.input = 0;
    Object.defineProperty((base.nodes[3] as { config: object }).config, "joinInput", { enumerable: false, get() { reads += 1; return undefined; } });
    const workflow = deepFreeze(base);
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "condition");
    Object.defineProperty(Object.prototype, "condition", { value: { equals: 1 }, configurable: true });
    const create = vi.spyOn(frontier, "createWorkflowFrontier");
    let admitted: AgentWorkflowRunOutput, general: AgentWorkflowRunOutput, admittedReads = 0;
    try {
      admitted = await runner().run(workflow, { input: 1 });
      admittedReads = reads; reads = 0;
      expect(create.mock.results[0]?.value).toBeDefined();
      create.mockReturnValue(undefined);
      general = await runner().run(workflow, { input: 1 });
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "condition");
      else Object.defineProperty(Object.prototype, "condition", previous);
    }
    expect(admitted!.status).toBe("succeeded");
    // Validation reads it too; the admitted path adds no speculative read over the general scan.
    expect(admittedReads).toBe(reads);
    expect(comparable(admitted!)).toEqual(comparable(general!));
  });

  // review #3824 (P2): a frozen list behind a Proxy could change inherited iteration; Proxies are never admitted.
  it.each(["nodes", "edges", "workflow"] as const)("refuses a Proxy-backed frozen %s", (part) => {
    const base = chain(3);
    let traps = 0;
    const count = <K extends keyof ProxyHandler<object>>(name: K) => (...args: unknown[]) => { traps += 1; return (Reflect[name as keyof typeof Reflect] as (...a: unknown[]) => unknown)(...args); };
    const reverse = <T extends object>(target: T) => new Proxy(target, {
      get(t, key, receiver) {
        traps += 1;
        if (key === Symbol.iterator) return function* () { yield* [...Array.prototype.values.call(t as unknown as unknown[])].reverse(); };
        return Reflect.get(t, key, receiver);
      },
      getPrototypeOf: count("getPrototypeOf"), ownKeys: count("ownKeys"), getOwnPropertyDescriptor: count("getOwnPropertyDescriptor"),
      isExtensible: count("isExtensible"), has: count("has")
    } as ProxyHandler<T>);
    const workflow = part === "workflow" ? reverse(base)
      : Object.freeze({ ...base, [part]: reverse(base[part] as unknown as object) }) as unknown as AgentWorkflow;
    traps = 0;
    expect(frontier.createWorkflowFrontier(workflow, new Set(), new Set(), new Set())).toBeUndefined();
    // Refused before any reflection reaches the Proxy (review #3863).
    expect(traps).toBe(0);
  });

  // review #3824 (P2): a genuine frontier readiness rejection (forced once for one candidate) must not have read the
  // ready sibling's input first: its reads equal the general scan's.
  it("does not materialize a ready sibling before a frontier candidate is rejected", async () => {
    const reads = { admitted: 0, general: 0 };
    let mode: keyof typeof reads = "admitted";
    const base = copy(graph(["root", "left", "right", "join"], [["root", "left"], ["root", "right"], ["left", "join"], ["right", "join"]]));
    Object.defineProperty((base.nodes[1] as { config: object }).config, "joinInput", { enumerable: false, get() { reads[mode] += 1; return undefined; } });
    const workflow = deepFreeze(base);
    const real = scheduling.nodeIsReady;
    let rejectOnce = true;
    vi.spyOn(scheduling, "nodeIsReady").mockImplementation((...args: Parameters<typeof real>) => {
      if (args[0] === "right" && rejectOnce) { rejectOnce = false; return false; }
      return real(...args);
    });
    const create = vi.spyOn(frontier, "createWorkflowFrontier");
    const admitted = await runner().run(workflow, { input: 1 });
    expect(admitted.status).toBe("succeeded");
    expect(create.mock.results[0]?.value).toBeDefined();
    mode = "general"; rejectOnce = true; create.mockReturnValue(undefined);
    const general = await runner().run(workflow, { input: 1 });
    expect(general.status).toBe("succeeded");
    expect(reads.admitted).toBe(reads.general);
    // The frontier really rejected "right" and retried the SAME barrier with the full scan (both siblings scheduled after
    // root), whereas the general-only control left "right" for the next barrier (review #3863).
    const after = (run: AgentWorkflowRunOutput) => run.checkpoints.filter((c) => c.phase === "after_superstep").map((c) => c.nextNodeIds);
    expect(after(admitted)[0]).toEqual(["left", "right"]);
    expect(after(general)[0]).toEqual(["left"]);
  });

  // review #3863/#3923: both schedulers walk node lists by index, never through the Array iterator, so host code that
  // replaces Array iteration (before import or mid-run) cannot make the frontier and the general scan diverge.
  it.each(["before the run", "mid-run"] as const)("matches the general scan when Array iteration is replaced %s", async (when) => {
    const workflow = graph(["root", "b", "a", "join"], [["root", "a"], ["root", "b"], ["a", "join"], ["b", "join"]]);
    const intrinsic = Array.prototype[Symbol.iterator];
    let fired = 0;
    // Replaced and REVERSING for the definition's own node and edge arrays (intrinsic order elsewhere, so the rest of the
    // runtime keeps working): a scheduler that went back to for...of over them would reorder its admissions (review #3946).
    const definitionArrays = new Set<unknown>([workflow.nodes, workflow.edges]);
    const reversed = function (this: unknown[]) {
      fired += 1;
      if (!definitionArrays.has(this)) return intrinsic.call(this);
      const backwards: unknown[] = [];
      for (let index = this.length - 1; index >= 0; index -= 1) backwards[backwards.length] = this[index];
      return intrinsic.call(backwards);
    };
    const set = (value: unknown) => Object.defineProperty(Array.prototype, Symbol.iterator, { configurable: true, writable: true, value });
    const run = async (disabled: boolean) => {
      const create = vi.spyOn(frontier, "createWorkflowFrontier");
      if (disabled) create.mockReturnValue(undefined);
      const nodeOrder: string[] = [];
      try {
        if (when === "before the run") set(reversed);
        await new AgentWorkflowRunner({ runtime: new OmegaRuntime(), onEvent: (event) => {
          if (event.kind === "workflow.checkpointed") {
            const ids = event.nextNodeIds as readonly string[]; let line = "";
            for (let index = 0; index < ids.length; index += 1) line += (index ? "," : "") + ids[index];
            nodeOrder.push(line);
          }
          if (when === "mid-run" && event.kind === "workflow.step.finished" && event.nodeId === "root") set(reversed);
        } }).run(workflow, { input: 1 });
      } finally { set(intrinsic); }
      const admitted = create.mock.results[0]?.value !== undefined;
      create.mockRestore();
      return { admitted, checkpoints: nodeOrder };
    };
    fired = 0;
    const actual = await run(false);
    expect(fired).toBeGreaterThan(0); // the replacement really ran during the run
    const expected = await run(true);
    expect(actual.admitted).toBe(true);
    expect(actual.checkpoints).toEqual(expected.checkpoints);
  });

  it("refuses a frozen definition whose scheduler-visible field is an accessor", () => {
    const base = copy(chain(3));
    Object.defineProperty(base.edges[1]!, "source", { enumerable: true, get: () => "n1" });
    expect(frontier.createWorkflowFrontier(deepFreeze(base), new Set(), new Set(), new Set())).toBeUndefined();
    expect(frontier.createWorkflowFrontier(chain(3), new Set(), new Set(), new Set())).toBeDefined();
  });

  it("deopts when inherited conditions make runtime routing non-exhaustive", async () => {
    async function run() {
      const base = graph(["root", "live", "dead", "join"], [["root", "live"], ["root", "dead"], ["live", "join"], ["dead", "join"]]);
      const workflow: AgentWorkflow = deepFreeze({
        ...base,
        nodes: base.nodes.map((node) => node.id === "dead" ? { ...node, config: { input: 0 } } : node)
      });
      return runner().run(workflow, { input: 1 });
    }
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "condition");
    Object.defineProperty(Object.prototype, "condition", { value: { equals: 1 }, configurable: true });
    try {
      const create = vi.spyOn(frontier, "createWorkflowFrontier");
      const actual = await run();
      expect(create.mock.results[0]?.value).toBeDefined();
      create.mockReturnValue(undefined);
      const expected = await run();
      expect(expected.steps.map((step) => step.nodeId)).toEqual(["root", "live", "dead", "join"]);
      expect(comparable(actual)).toEqual(comparable(expected));
    } finally {
      if (previous === undefined) Reflect.deleteProperty(Object.prototype, "condition");
      else Object.defineProperty(Object.prototype, "condition", previous);
    }
  });

  it("retains the general scan for raw and copied config conditions and dead branches", async () => {
    const base = graph(["root", "live", "dead", "join"], [["root", "live"], ["root", "dead"], ["live", "join"], ["dead", "join"]]);
    const conditional: AgentWorkflow = { ...base, edges: base.edges.map((edge) => edge.target === "dead" ? { ...edge, config: { condition: { equals: 0 } } } : edge) };
    for (const workflow of [conditional, copy(conditional)]) {
      const ready = vi.spyOn(scheduling, "nodeIsReady");
      const run = await runner().run(workflow, { input: 1 });
      expect(run.steps.map((step) => step.nodeId)).toEqual(["root", "live", "join"]);
      expect(ready.mock.calls.some(([id]) => id === "dead")).toBe(true);
      ready.mockRestore();
    }
  });

  it("retains dead-root semantics with explicit entries", async () => {
    const workflow = graph(["root", "dead", "deadChild", "join"], [["root", "join"], ["dead", "deadChild"], ["deadChild", "join"]], ["root"]);
    const ready = vi.spyOn(scheduling, "nodeIsReady");
    const actual = await runner().run(workflow, { input: 1 });
    expect(ready.mock.calls.some(([id]) => id === "dead")).toBe(true);
    expect(actual.steps.map((step) => step.nodeId)).toEqual(["root", "join"]);
    expect(crossGraph(actual, workflow)).toEqual(crossGraph(await runner().run(fullScan(workflow), { input: 1 }), fullScan(workflow)));
  });

  it.each([
    ["unbounded input", { kind: "input" }],
    ["unbounded decision", { kind: "decision" }],
    ["unbounded output", { kind: "output" }],
    ["tool", { kind: "tool", config: { tool: "dynamic" } }],
    ["nested workflow", { kind: "workflow" }],
    ["map", { kind: "map" }],
    ["wait", { kind: "wait" }],
    ["approval", { kind: "approval" }],
    ["routed agent", { kind: "agent", handoffs: "route" }],
    ["cached agent", { kind: "agent", cache: {} }],
    ["input mapping", { kind: "decision", config: { input: 1, inputFrom: "input" } }],
    ["interpolation", { kind: "decision", config: { input: "{{input}}" } }],
    ["command constant", { kind: "decision", config: { input: { omegaCommand: { goto: "n1" } } } }]
  ] as const)("rejects nodes capable of dynamic routing: %s", (_name, node) => {
    const base = chain(2);
    const workflow: AgentWorkflow = deepFreeze({ ...base, nodes: [{ ...node, id: "n0" }, base.nodes[1]!] });
    expect(frontier.createWorkflowFrontier(workflow, new Set(), new Set(), new Set())).toBeUndefined();
  });

  it.each([
    { condition: { exists: true } },
    { config: { condition: { exists: true } } },
    { kind: "fallback" },
    { kind: "branch" },
    { loop: { until: { equals: 0 }, maxPasses: 2 } }
  ] as const)("rejects nonstatic edges: %j", (edge) => {
    const base = chain(2);
    const workflow = deepFreeze({ ...base, edges: [{ ...base.edges[0]!, ...edge }] });
    expect(frontier.createWorkflowFrontier(workflow, new Set(), new Set(), new Set())).toBeUndefined();
    expect(frontier.createWorkflowFrontier(copy(workflow), new Set(), new Set(), new Set())).toBeUndefined();
  });

  it("rejects cycles and checkpoint sets incompatible with static routing", () => {
    const base = chain(2);
    expect(frontier.createWorkflowFrontier(deepFreeze({ ...base, edges: [...base.edges, { id: "back", source: "n1", target: "n0" }] }), new Set(), new Set(), new Set())).toBeUndefined();
    expect(frontier.createWorkflowFrontier(base, new Set(["n0"]), new Set(["n0"]), new Set())).toBeUndefined();
    expect(frontier.createWorkflowFrontier(base, new Set(), new Set(), new Set(["e0"]))).toBeUndefined();
  });

  it("falls back when a supplied checkpoint never activated an original root", async () => {
    const workflow = graph(["a", "b", "c", "d", "join"], [["a", "c"], ["b", "d"], ["c", "join"], ["d", "join"]]);
    const partial = await runner().run({ ...workflow, entryNodeIds: ["a"] }, { input: 1 });
    const checkpoint = copy(partial.checkpoints[0]!);
    const create = vi.spyOn(frontier, "createWorkflowFrontier");
    const actual = await runner().resume(workflow, { input: 1 }, { checkpoint, allowGraphChange: true });
    expect(create.mock.results[0]?.value).toBeUndefined();
    create.mockReturnValue(undefined);
    const control = await runner().resume(workflow, { input: 1 }, { checkpoint, allowGraphChange: true });
    expect(comparable(actual)).toEqual(comparable(control));
    expect(actual.steps.map((step) => step.nodeId)).toEqual(["a", "c", "join"]);
  });

  const loop: AgentWorkflow = deepFreeze({
    ...graph(["root", "body", "end"], [["root", "body"]]),
    edges: [
      { id: "start", source: "root", target: "body" },
      { id: "repeat", source: "body", target: "body", loop: { until: { equals: 0 }, maxPasses: 3 } },
      { id: "exit", source: "body", target: "end", kind: "fallback" }
    ]
  });
  const send: AgentWorkflow = deepFreeze({
    ...graph(["root", "worker", "join"], [["root", "worker"], ["worker", "join"]]),
    nodes: [
      { id: "root", kind: "input", config: { input: { omegaCommand: { send: [{ node: "worker", input: 1 }, { node: "worker", input: 2 }] } } } },
      { id: "worker", kind: "decision" },
      { id: "join", kind: "output" }
    ]
  });
  const branchBase = graph(["root", "dead", "live", "join"], [["root", "dead"], ["root", "live"], ["dead", "join"], ["live", "join"]]);
  const branch: AgentWorkflow = deepFreeze({ ...branchBase, edges: branchBase.edges.map((edge) =>
    edge.id === "e0" ? { ...edge, condition: { equals: 0 } } : edge.id === "e1" ? { ...edge, kind: "fallback" } : edge) });

  it.each([["loop", loop], ["Send", send], ["conditional fallback join", branch]] as const)("keeps exact fallback and every-boundary resume for raw/copied %s", async (_name, definition) => {
    for (const workflow of [definition, copy(definition)]) {
      const create = vi.spyOn(frontier, "createWorkflowFrontier");
      const actual = await runner().run(workflow, { input: 1 });
      expect(actual.status).toBe("succeeded");
      expect(create.mock.results[0]?.value).toBeUndefined();
      create.mockReturnValue(undefined);
      const expected = await runner().run(workflow, { input: 1 });
      expect(comparable(actual)).toEqual(comparable(expected));
      create.mockRestore();
      for (const [index, checkpoint] of actual.checkpoints.entries()) {
        const resumed = await runner().resume(copy(workflow), { input: 1 }, { checkpoint: copy(checkpoint) });
        const disabled = vi.spyOn(frontier, "createWorkflowFrontier").mockReturnValue(undefined);
        const control = await runner().resume(copy(workflow), { input: 1 }, { checkpoint: copy(expected.checkpoints[index]!) });
        disabled.mockRestore();
        expect(comparable(resumed)).toEqual(comparable(control));
      }
    }
  });

  it("reconstructs both sleeping joins and eligible successful siblings after failure", async () => {
    const base = graph(["root", "join", "good", "bad", "middle", "leaf"], [
      ["root", "good"], ["root", "bad"], ["good", "join"], ["bad", "middle"], ["middle", "join"], ["good", "leaf"]
    ]);
    const workflow: AgentWorkflow = deepFreeze({ ...base, nodes: base.nodes.map((node) => node.id === "bad" ? { id: "bad", kind: "agent", config: { agentId: "worker" } } : node) });
    function agentRunner(fail: boolean) {
      const provider = functionModel({ id: "frontier-model", respond: () => fail ? new Error("fixture failure") : "ok" });
      return new AgentWorkflowRunner({
        runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider) }),
        agents: [{ id: "worker", name: "Worker", model: provider.id, instructions: "Reply.", memory: { enabled: false } }]
      });
    }
    const create = vi.spyOn(frontier, "createWorkflowFrontier");
    const failed = await agentRunner(true).run(workflow, { input: 1 });
    expect(create.mock.results[0]?.value).toBeDefined();
    expect(failed.status).toBe("failed");
    const checkpoint = failed.checkpoints.at(-1)!;
    expect(checkpoint.phase).toBe("failed");
    expect(checkpoint.completedNodeIds).toEqual(["root", "good"]);
    const resumed = await agentRunner(false).resume(workflow, { input: 1 }, { checkpoint: copy(checkpoint) });
    create.mockReturnValue(undefined);
    const control = await agentRunner(false).resume(workflow, { input: 1 }, { checkpoint: copy(checkpoint) });
    expect(resumed.status).toBe("succeeded");
    expect(comparable(resumed)).toEqual(comparable(control));
    expect(resumed.checkpoints.filter((item) => item.phase === "after_superstep").map((item) => item.nextNodeIds)).toEqual([["middle", "leaf"], ["join"], []]);
  });

  it("preserves waiting siblings and resumption on the general path", async () => {
    const base = graph(["root", "join", "good", "wait", "middle", "leaf"], [
      ["root", "good"], ["root", "wait"], ["good", "join"], ["wait", "middle"], ["middle", "join"], ["good", "leaf"]
    ]);
    const workflow: AgentWorkflow = { ...base, nodes: base.nodes.map((node) => node.id === "wait" ? { id: "wait", kind: "wait" } : node) };
    const waiting = await runner().run(workflow, { input: 1 });
    expect(waiting.status).toBe("waiting");
    const checkpoint: AgentWorkflowCheckpoint = copy(waiting.checkpoints.at(-1)!);
    const input = { input: 1, metadata: { workflowResumes: { wait: 1 } } };
    const resumed = await runner().resume(workflow, input, { checkpoint });
    vi.spyOn(frontier, "createWorkflowFrontier").mockReturnValue(undefined);
    const control = await runner().resume(workflow, input, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(comparable(resumed)).toEqual(comparable(control));
    expect(resumed.steps.map((step) => step.nodeId)).toEqual(["root", "good", "wait", "wait", "middle", "leaf", "join"]);
  });
});

// The full-scan reference adds an edge condition, so its graph, and the graph fingerprint on its checkpoints, differ
// from the frontier run's. Each side must carry exactly its own graph's fingerprint; everything else must match.
// Defined at the end so that no line above moves.
function crossGraph(run: AgentWorkflowRunOutput, graph: AgentWorkflow) {
  const own = workflowGraphFingerprint(graph);
  expect(typeof own).toBe("string");
  const checkpoints = run.checkpoints.map((checkpoint) => {
    const { graphFingerprint, ...rest } = checkpoint;
    expect(graphFingerprint).toBe(own);
    return rest;
  });
  return normalize({ status: run.status, output: run.output, supersteps: run.supersteps, steps: run.steps, checkpoints });
}

import { workflowGraphFingerprint } from "./workflow-graph-fingerprint.js";
