import type { OmegaAppRunOptions } from "./framework.js";
import { snapshotComposedRunOptions } from "./composed-runs.js";
import { ownField } from "./own-fields.js";
import type { AgentId, AgentSpec, RunOutput } from "./types.js";

/** Maximum agents one router ranks, across all of its trees. */
export const FOREST_ROUTER_MAX_AGENTS = 256;

/**
 * One dense vector per text, in input order, all of one dimension. The router embeds every agent's text in a single
 * call, so the function must accept up to {@link FOREST_ROUTER_MAX_AGENTS} texts at once; the router does not chunk.
 */
export type ForestRouterEmbed = (texts: string[]) => Promise<number[][]>;

/** The existing app owns registration, providers, tools, approvals, memory and routing. */
export interface ForestRouterApp {
  run(agentId: AgentId, input: string, options?: OmegaAppRunOptions): Promise<RunOutput>;
  /** Source of each agent's description and instructions, read again on every route. */
  getAgent(agentId: AgentId): AgentSpec;
  /** An app-level embeddings provider, used when the router is given no `embed`. `OmegaApp` has none. */
  embed?: ForestRouterEmbed;
}

/** A named group of agents. A route names the tree of the agent it picks. */
export interface ForestRouterTree {
  readonly id: string;
  readonly agents: readonly AgentId[];
}

interface ForestRouterBaseOptions {
  readonly app: ForestRouterApp;
  /** Embeds the agent texts and each task. Defaults to `app.embed`; required when the app has none. */
  readonly embed?: ForestRouterEmbed;
  /** Lowest cosine similarity, from -1 through 1, the best agent needs; a score equal to it wins. Unset, the best agent always wins. */
  readonly threshold?: number;
  /**
   * Agent that runs when the best score is below `threshold`. Without one, such a route throws a `ForestRouterError`.
   * It is checked through `app.getAgent` when the router is created: an unknown id throws a `TypeError`.
   */
  readonly fallback?: AgentId;
}

/** Exactly one of `trees` or `agents`: 1..256 distinct agent ids in all. */
export type ForestRouterOptions = ForestRouterBaseOptions & (
  | { readonly trees: readonly ForestRouterTree[]; readonly agents?: never }
  | { readonly agents: readonly AgentId[]; readonly trees?: never }
);

export interface ForestRouterCandidate {
  /** Present when the router was built from `trees`. */
  readonly treeId?: string;
  readonly agentId: AgentId;
  /** Cosine similarity between the task and the agent's text; 0 when either vector is all zeros. */
  readonly score: number;
}

export interface ForestRoute extends ForestRouterCandidate {
  /** Every agent, best first; equal scores keep declaration order. */
  readonly ranked: readonly ForestRouterCandidate[];
  /** True when the best score was below the threshold and `fallback` was picked; `score` is still the best score. */
  readonly fallback?: true;
}

export interface ForestRouterRunResult {
  readonly route: ForestRoute;
  readonly output: RunOutput;
}

export interface ForestRouter {
  /** Ranks the agents for a task without running any of them. */
  route(task: string): Promise<ForestRoute>;
  /**
   * Routes, then runs the chosen agent with the task through `app.run`. Journal/resume state is refused. An aborted
   * `signal` stops it before routing and after each embed, throwing the signal's reason.
   */
  run(task: string, runOptions?: OmegaAppRunOptions): Promise<ForestRouterRunResult>;
}

/** The best score is below the router's threshold and it has no fallback agent. */
export class ForestRouterError extends Error {
  readonly code = "below_threshold" as const;
  constructor(readonly threshold: number, readonly score: number, readonly ranked: readonly ForestRouterCandidate[]) {
    super(`No agent reached the forest router threshold ${threshold} (best score ${score}).`);
    this.name = "ForestRouterError";
  }
}

/**
 * Routes a task to the registered agent whose text (its own `description` and `instructions` data fields) is most
 * similar to the task by cosine similarity of `embed` vectors. Agent vectors are cached per router and embedded again
 * only when an agent's text changes; the task is embedded on every route. No child app is created.
 */
export function createForestRouter(options: ForestRouterOptions): ForestRouter {
  const app = ownField(options, "app");
  const run = app == null ? undefined : ownField(app, "run");
  const getAgent = app == null ? undefined : ownField(app, "getAgent");
  if (typeof run !== "function" || typeof getAgent !== "function") {
    throw new TypeError("Forest router requires an app with run and getAgent functions.");
  }
  const suppliedEmbed = ownField(options, "embed");
  const embedHolder = suppliedEmbed == null ? app : undefined;
  const embed = suppliedEmbed == null ? ownField(app, "embed") : suppliedEmbed;
  if (typeof embed !== "function") {
    throw new TypeError("Forest router requires an embed function: the app has no embeddings provider.");
  }
  const candidates = readCandidates(options);
  const threshold = ownField(options, "threshold");
  if (threshold !== undefined && (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < -1 || threshold > 1)) {
    throw new RangeError("Forest router threshold must be a number from -1 through 1.");
  }
  const fallback = ownField(options, "fallback");
  if (fallback !== undefined) {
    requireId(fallback, "Forest router fallback");
    try { Reflect.apply(getAgent, app, [fallback]); }
    catch { throw new TypeError(`Forest router fallback is not a registered agent: ${fallback}.`); }
  }

  const embedTexts = async (texts: string[]): Promise<number[][]> =>
    vectors(await Reflect.apply(embed, embedHolder, [texts]), texts.length);
  let cache: { readonly key: string; readonly vectors: Promise<number[][]> } | undefined;

  async function route(task: string, signal?: AbortSignal): Promise<ForestRoute> {
    if (typeof task !== "string" || task.trim().length === 0) throw new TypeError("Forest router task must be a non-empty string.");
    signal?.throwIfAborted();
    const texts = candidates.map(({ agentId }) => agentText(Reflect.apply(getAgent!, app, [agentId]), agentId));
    const key = JSON.stringify(texts);
    if (cache?.key !== key) {
      const entry = { key, vectors: embedTexts(texts) };
      cache = entry;
      // A failed batch is not kept: the next route embeds again.
      entry.vectors.catch(() => { if (cache === entry) cache = undefined; });
    }
    const agentVectors = await cache.vectors;
    signal?.throwIfAborted();
    const [query] = await embedTexts([task]);
    signal?.throwIfAborted();
    if (query!.length !== agentVectors[0]!.length) throw new TypeError("Forest router task embedding has a different dimension than the agents'.");
    const ranked = candidates
      .map((candidate, index) => ({ ...candidate, score: cosine(query!, agentVectors[index]!) }))
      .sort((left, right) => right.score - left.score);
    const best = ranked[0]!;
    if (threshold !== undefined && best.score < threshold) {
      if (fallback === undefined) throw new ForestRouterError(threshold, best.score, ranked);
      return { agentId: fallback, score: best.score, ranked, fallback: true };
    }
    return { ...best, ranked };
  }

  return {
    route: (task) => route(task),
    async run(task, runOptions) {
      // Refuse per-execution state before embedding anything; snapshot getters once.
      const controls = snapshotComposedRunOptions(runOptions, "Forest router");
      const signal = ownField(controls, "signal");
      const chosen = await route(task, signal instanceof AbortSignal ? signal : undefined);
      const output = await Reflect.apply(run, app, [chosen.agentId, task, controls]) as RunOutput;
      return { route: chosen, output };
    }
  };
}

function requireId(id: unknown, what: string): asserts id is string {
  if (typeof id !== "string" || id.trim().length === 0) throw new TypeError(`${what} must be a non-empty string.`);
}

/** Snapshot of the configured agents (slot reads, not a caller iterator), in declaration order. */
function readCandidates(options: ForestRouterOptions): ForestRouterCandidate[] {
  const trees = ownField(options, "trees");
  const agents = ownField(options, "agents");
  if ((trees === undefined) === (agents === undefined)) throw new TypeError("Forest router requires exactly one of trees or agents.");
  const candidates: { treeId?: string; agentId: AgentId; score: number }[] = [];
  const add = (list: unknown, treeId: string | undefined) => {
    const count = Array.isArray(list) ? ownField(list, "length") : undefined;
    if (typeof count !== "number") throw new TypeError("Forest router agents must be an array of agent ids.");
    for (let index = 0; index < count; index++) {
      const agentId = ownField(list as unknown[], index);
      requireId(agentId, "Forest router agent ids");
      if (candidates.some((candidate) => candidate.agentId === agentId)) throw new TypeError(`Forest router agents must be distinct: ${agentId}.`);
      candidates.push(treeId === undefined ? { agentId, score: 0 } : { treeId, agentId, score: 0 });
    }
  };
  if (agents !== undefined) {
    add(agents, undefined);
  } else {
    const count = Array.isArray(trees) ? ownField(trees, "length") : undefined;
    if (typeof count !== "number") throw new TypeError("Forest router trees must be an array.");
    const treeIds: string[] = [];
    for (let index = 0; index < count; index++) {
      const tree = ownField(trees as unknown[], index);
      if (tree === null || typeof tree !== "object") throw new TypeError("Forest router trees must be objects.");
      const id = ownField(tree, "id");
      requireId(id, "Forest router tree ids");
      if (treeIds.includes(id)) throw new TypeError(`Forest router tree ids must be distinct: ${id}.`);
      treeIds.push(id);
      add(ownField(tree, "agents"), id);
    }
  }
  if (candidates.length < 1 || candidates.length > FOREST_ROUTER_MAX_AGENTS) {
    throw new RangeError(`Forest router requires 1..${FOREST_ROUTER_MAX_AGENTS} agents.`);
  }
  return candidates.map(({ score: _score, ...candidate }) => candidate as ForestRouterCandidate);
}

const capturedDescriptor = Object.getOwnPropertyDescriptor;
const capturedHasOwn = Object.hasOwn;
/**
 * The spec's own `description` and `instructions` data fields (no getter runs), joined by a newline. An agent with
 * neither is embedded as its own `name` data field, else its id, because some embedding providers refuse empty input.
 */
function agentText(spec: unknown, agentId: AgentId): string {
  if (spec === null || typeof spec !== "object") throw new TypeError("Forest router app.getAgent returned no agent spec.");
  const parts: string[] = [];
  for (const key of ["description", "instructions"]) {
    const descriptor = capturedDescriptor(spec, key);
    const value = descriptor !== undefined && capturedHasOwn(descriptor, "value") ? descriptor.value : undefined;
    if (typeof value === "string" && value.trim().length > 0) parts.push(value);
  }
  if (parts.length > 0) return parts.join("\n");
  const name = capturedDescriptor(spec, "name");
  const named = name !== undefined && capturedHasOwn(name, "value") ? name.value : undefined;
  return typeof named === "string" && named.trim().length > 0 ? named : agentId;
}

function vectors(value: unknown, count: number): number[][] {
  const length = Array.isArray(value) ? ownField(value, "length") : undefined;
  if (length !== count) throw new TypeError("Forest router embed must return one vector per text.");
  const result: number[][] = [];
  for (let index = 0; index < count; index++) {
    const vector = ownField(value as unknown[], index);
    const dimensions = Array.isArray(vector) ? ownField(vector, "length") : undefined;
    if (typeof dimensions !== "number" || dimensions < 1) throw new TypeError("Forest router embeddings must be nonempty arrays.");
    const copy: number[] = [];
    for (let slot = 0; slot < dimensions; slot++) {
      const component = ownField(vector as unknown[], slot);
      if (typeof component !== "number" || !Number.isFinite(component)) throw new TypeError("Forest router embeddings must hold finite numbers.");
      copy.push(component);
    }
    if (result.length > 0 && copy.length !== result[0]!.length) throw new TypeError("Forest router embeddings must share one dimension.");
    result.push(copy);
  }
  return result;
}

/** Cosine similarity of two equal-length vectors, each scaled by its largest component first so no square overflows. */
function cosine(left: readonly number[], right: readonly number[]): number {
  const leftScale = maxAbs(left);
  const rightScale = maxAbs(right);
  if (leftScale === 0 || rightScale === 0) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index++) {
    const x = left[index]! / leftScale;
    const y = right[index]! / rightScale;
    dot += x * y;
    leftNorm += x * x;
    rightNorm += y * y;
  }
  return Math.min(1, Math.max(-1, dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))));
}

function maxAbs(vector: readonly number[]): number {
  let max = 0;
  for (const component of vector) max = Math.max(max, Math.abs(component));
  return max;
}
