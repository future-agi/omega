// What a state edit does to each field, in words, and which finished nodes take one: one concern, pure.
// A declared channel goes through its reducer (append, messages, sum and merge add to the value; last replaces it); a
// key of a node's output replaces that key. Approval and wait nodes are decisions: the fork planner refuses to edit
// them (core's workflow-fork.ts, patch_forbidden_node_kind), so they are not offered as edit targets.

import type { StudioCheckpoint, StudioEntrySchemas, StudioRunView } from "@omega/studio-protocol/client";

export type EditEffect = "adds" | "replaces" | "reducer";

export interface EffectWords {
  readonly effect: EditEffect;
  /** One plain line said before saving. */
  readonly words: string;
}

export const REPLACES_WORDS = "Replaces the current value.";

/** What an edit of a declared channel with this reducer does to the channel's value. */
export function channelEffect(reducer: string): EffectWords {
  switch (reducer) {
    case "last": return { effect: "replaces", words: REPLACES_WORDS };
    case "append": return { effect: "adds", words: "Adds to the list: enter a list, and each value in it is appended." };
    case "messages": return { effect: "adds", words: "Adds to the messages: enter a list of messages; each is appended, and one with the id of an existing message replaces that message." };
    case "sum": return { effect: "adds", words: "Adds to the number: the number you enter is added to the current value." };
    case "merge": return { effect: "adds", words: "Merges into the object: the keys you enter are set, and the other keys stay." };
    default: return { effect: "reducer", words: "Goes to the app's own reducer, which decides the new value." };
  }
}

const isRecordValue = (value: unknown): boolean => value !== null && typeof value === "object" && !Array.isArray(value);

/** Why a value cannot go through a declared channel's reducer, naming the channel and the kind it takes (the reducers' own rules, core's workflow-reducers.ts). */
export function channelKindProblem(name: string, reducer: string, value: unknown): string | undefined {
  switch (reducer) {
    case "append": return Array.isArray(value) ? undefined : `${name} needs a list: put what you add in [ ].`;
    case "messages": return Array.isArray(value) && value.every(isRecordValue) ? undefined : `${name} needs a list of messages: put each message, an object in { }, in [ ].`;
    case "sum": return typeof value === "number" ? undefined : `${name} needs a number.`;
    case "merge": return isRecordValue(value) ? undefined : `${name} needs an object: put the keys you set in { }.`;
    default: return undefined;
  }
}

/** What an edit of a node's output does: each key typed replaces the same key. */
export function nodeOutputEffect(step: number, asJson = false): EffectWords {
  const [change, leave] = asJson ? ["key you write", "keys you leave out"] : ["field you change", "fields you leave alone"];
  return { effect: "replaces", words: `${REPLACES_WORDS} Each ${change} replaces the same key in this step's output at step ${step}; ${leave} stay as they are.` };
}

/** What an edit of a LangGraph graph's state does: only what was changed is sent, and the graph's own reducers decide. */
export const GRAPH_EFFECT_WORDS = "Only the values you change are sent. Where your graph adds to a value (a reducer), what you write is added to it, so write only what is new; any other value is replaced.";

/** Node kinds the fork planner refuses to edit. */
export const REFUSED_EDIT_KINDS: ReadonlySet<string> = new Set(["approval", "wait"]);

export interface RefusedNode { readonly nodeId: string; readonly kind: string }

type Step = StudioRunView["steps"][number];

function finishedAt(steps: readonly Step[] | undefined, checkpoint: Pick<StudioCheckpoint, "superstep"> | undefined): readonly Step[] {
  if (checkpoint === undefined) return [];
  return steps?.filter((step) => step.superstep === checkpoint.superstep && (Object.hasOwn(step, "status") ? step.status : undefined) === "succeeded") ?? [];
}

const kindOf = (step: Step): string => Object.hasOwn(step, "kind") && typeof step.kind === "string" ? step.kind : "";

/** The nodes that finished in the checkpoint's step and take an edit: what its values can be written as. */
export function editableStateNodes(steps: readonly Step[] | undefined, checkpoint: Pick<StudioCheckpoint, "superstep"> | undefined): string[] {
  return [...new Set(finishedAt(steps, checkpoint).filter((step) => !REFUSED_EDIT_KINDS.has(kindOf(step))).map((step) => step.nodeId))];
}

/** The nodes that finished in the checkpoint's step and that a state edit is refused for. */
export function refusedStateNodes(steps: readonly Step[] | undefined, checkpoint: Pick<StudioCheckpoint, "superstep"> | undefined): RefusedNode[] {
  const refused: RefusedNode[] = [];
  for (const step of finishedAt(steps, checkpoint)) {
    if (REFUSED_EDIT_KINDS.has(kindOf(step)) && !refused.some((node) => node.nodeId === step.nodeId)) refused.push({ nodeId: step.nodeId, kind: kindOf(step) });
  }
  return refused;
}

/** One sentence: why this node's output cannot be edited. */
export function refusedNodeWords(node: RefusedNode): string {
  const what = node.kind === "approval" ? "an approval" : "a wait for input";
  return `${node.nodeId} is ${what}, and a decision can't be edited: replay from the step before it to decide again.`;
}

const own = (value: unknown, key: string): unknown =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

/**
 * The part of a checkpoint's state an edit as `nodeId` can change: that node's output and the shared state. `before` is
 * the checkpoint's state, `after` the state the server returned for the fork.
 */
export function editedSides(before: unknown, after: unknown, nodeId: string): { readonly before: unknown; readonly after: unknown } {
  const side = (state: unknown) => {
    const output = own(own(state, "nodes"), nodeId), shared = own(state, "state");
    return { ...(output === undefined ? {} : { nodes: { [nodeId]: output } }), ...(shared === undefined ? {} : { state: shared }) };
  };
  return { before: side(before), after: side(after) };
}

/**
 * The values of a LangGraph graph's state that an edit replaced, before and after. A list is left out: the graph's reducer may have
 * added what was sent to it, and only the new branch shows what became of it.
 */
export function graphSides(before: Readonly<Record<string, unknown>>, sent: Readonly<Record<string, unknown>>): { readonly before: unknown; readonly after: unknown } {
  const known = Object.entries(sent).filter(([key, value]) => !Array.isArray(value) && !Array.isArray(own(before, key)));
  return { before: Object.fromEntries(known.map(([key]) => [key, own(before, key)] as const).filter(([, value]) => value !== undefined)), after: Object.fromEntries(known) };
}

/** The names of a LangGraph graph's state, as its process describes them; undefined where it does not. */
export function graphStateNames(schemas: Pick<StudioEntrySchemas, "state">): readonly string[] | undefined {
  const { state } = schemas;
  const properties = state?.source === "langgraph" ? own(state.schema, "properties") : undefined;
  return typeof properties === "object" && properties !== null && !Array.isArray(properties) ? Object.keys(properties) : undefined;
}
