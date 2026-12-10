// What a LangGraph run behind omega-bridge/1 waits for, and the resume value that answers it: one concern, pure.
// The bridge records a pause as the waiting step's `{ kind: "interrupt", value }`. The Python adapter sends one
// interrupt()'s value as it is, several as `[{ id, value }]`, and a compiled breakpoint as `{ breakpoint, node }`.
// Studio shows an interrupt as a wait (its value is what it asks; an answer resumes it) and a breakpoint as a
// breakpoint (Continue). Each answer is kept in the run's `workflowResumes` bag under the pause's key: one interrupt
// is keyed by its waiting checkpoint (`langgraph:<checkpoint>`); one of several by LangGraph's own interrupt id
// (`langgraph:id:<id>`), which stays the same while the run goes on to later checkpoints, so its row and a decision
// on it outlive the resume of a sibling. A resume sends only the answers that resume gave (its answered keys), and
// only for pauses still pending at the checkpoint, so an earlier answer left in the bag is never sent again. The
// value is the answer itself (an answer that looks like the adapter's command envelope is wrapped in one, so it stays
// a value), or `{ __omega_command__: { resume_map } }` keyed by interrupt id for the answered ones of several. A
// breakpoint takes no answer: the run resumes with its own input, which the adapter continues a static pause with.
// decodeWaitingFrame is the one place that reads a frame. A process that describes `pauseMarker` marks its frames, and
// the bridge records the decided shape as the waiting checkpoint's `state.bridge.pause` (langGraphPauseMarker); that
// marker alone then decides: a breakpoint, or one interrupt per listed id (`langgraph:id:<id>`, also for a single
// one, so the interrupt left after a partial resume keeps its row), or, for a single interrupt without an id, the
// checkpoint key and the bare answer; an unreadable marker is no pause. An interrupt() whose value is shaped like
// several interrupts or like a breakpoint stays one interrupt. Only an unmarked frame (an older process, or a run
// recorded before the marker) is read from its value's shape, where such an interrupt() is read as those; there, with
// exactly two interrupts, once one is answered the adapter sends the other as a bare value without its id, so that
// one is then keyed by its checkpoint (a limitation of the unmarked frames).
// A resumeRun `command` (resume/update/goto) at interrupt()s keeps its answers under those same pause keys and its
// update/goto under `langgraph-command:<checkpoint>`; a resume that carried it lists that key among its answered keys
// and resumes with one envelope of all of them: one native Command (`resume_map` by id, or the bare `resume` of a
// single interrupt without an id, as an answer would go). That update/goto is for that one resume: every later resume
// drops it from the bag (resume-input.ts), whether the adapter applied the command or refused it.

import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowStepResult, JsonObject, JsonValue } from "@omega/core";

const ENVELOPE = "__omega_command__";
/**
 * Run metadata an answer-resume writes: `{ checkpointId, keys }`, the waiting checkpoint it answered and the keys it
 * answered there. A Continue that recovers that resume, interrupted at the same checkpoint, sends exactly those again.
 */
export const STUDIO_LANGGRAPH_ANSWERS = "studioLangGraphAnswers";
const PREFIX = "langgraph:";
const ID_PREFIX = `${PREFIX}id:`;
const COMMAND_PREFIX = "langgraph-command:";

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: JsonObject, key: string): JsonValue | undefined => (Object.hasOwn(value, key) ? value[key] : undefined);

/** One pause of a waiting LangGraph step: an interrupt waiting for an answer, or a compiled breakpoint. */
export type LangGraphPause =
  | { readonly kind: "interrupt"; readonly key: string; readonly id: string | null; readonly value: JsonValue;
      /** The JSON Schema the interrupt declared for its answer (`interrupt(value, response_schema=...)`); absent when it has none. */
      readonly responseSchema?: JsonObject }
  | { readonly kind: "breakpoint"; readonly key: string; readonly when: "before" | "after";
      /** The bare name of the node it reported (the first of `nodes`). */
      readonly node: string;
      /** The graph node names that hold the paused graph, outermost first: each `ns` segment's text before its first `:`. Empty at the root. */
      readonly path: readonly string[];
      /** Every node of the superstep the breakpoint matched, as bare names; `[node]` when the process named only one. */
      readonly nodes: readonly string[];
      /** True when the process named the pending nodes (the marker carried `nodes`); absent for an older process, whose single node is only inferred. */
      readonly listed?: true };

/** The `workflowResumes` key of a resumeRun command's update/goto at a checkpoint (not a pause key: no row answers it). */
export function langGraphCommandKey(checkpointId: string): string {
  return `${COMMAND_PREFIX}${checkpointId}`;
}

/** Whether a `workflowResumes` key is a resumeRun command's update/goto (it applies to the resume that carried it only). */
export function isLangGraphCommandKey(key: string): boolean {
  return key.startsWith(COMMAND_PREFIX);
}

/** Whether a row's key is one this module made (a LangGraph pause behind the bridge). */
export function isLangGraphPauseKey(key: string): boolean {
  return key.startsWith(PREFIX);
}

/** Whether a row's key is a pause of this run's own LangGraph graph (a bridged LangGraph run), not a native wait keyed alike. */
export function isLangGraphPauseOf(workflow: Pick<AgentWorkflow, "metadata"> | undefined, key: string): boolean {
  return isLangGraphBridge(workflow) && isLangGraphPauseKey(key);
}

/** Whether the workflow is a LangGraph entry behind omega-bridge/1 (the only one whose pauses this module reads). */
export function isLangGraphBridge(workflow: Pick<AgentWorkflow, "metadata"> | undefined): boolean {
  const metadata = workflow?.metadata;
  return isObject(metadata) && own(metadata, "studioAdapter") === "bridge" && own(metadata, "bridgeFramework") === "langgraph";
}

/** The pause marker the bridge recorded on a waiting checkpoint (`state.bridge.pause`); undefined when it has none. */
export function langGraphPauseMarker(checkpoint: Pick<AgentWorkflowCheckpoint, "state"> | undefined): JsonValue | undefined {
  const bridge = checkpoint === undefined ? undefined : own(checkpoint.state, "bridge");
  return isObject(bridge) ? own(bridge, "pause") : undefined;
}

/**
 * The pauses a step's `waiting` describes at `checkpointId`; empty when it is not a bridged LangGraph pause. `marker` is
 * the checkpoint's recorded pause marker (langGraphPauseMarker): when present it decides; when absent the value's shape does.
 */
export function langGraphPauses(
  workflow: Pick<AgentWorkflow, "metadata"> | undefined, waiting: unknown, checkpointId: string, marker?: JsonValue
): LangGraphPause[] {
  if (!isLangGraphBridge(workflow)) return [];
  const frame = decodeWaitingFrame(waiting, marker);
  if (frame === undefined) return [];
  const key = `${PREFIX}${checkpointId}`;
  switch (frame.kind) {
    case "breakpoint": return [{ kind: "breakpoint", key, when: frame.when, node: frame.node, path: frame.path, nodes: frame.nodes, ...(frame.listed === true ? { listed: true as const } : {}) }];
    case "interrupts": return frame.items.map((item) => ({ kind: "interrupt", key: `${ID_PREFIX}${item.id}`, id: item.id, value: item.value,
      ...(item.responseSchema === undefined ? {} : { responseSchema: item.responseSchema }) }));
    case "interrupt": return [{ kind: "interrupt", key, id: null, value: frame.value }];
  }
}

/** What one waiting frame of the bridge says: from its recorded marker when it has one, else from its value's shape. */
type WaitingFrame =
  | { readonly kind: "breakpoint"; readonly when: "before" | "after"; readonly node: string; readonly path: readonly string[]; readonly nodes: readonly string[]; readonly listed?: true }
  | { readonly kind: "interrupts"; readonly items: ReadonlyArray<{ readonly id: string; readonly value: JsonValue; readonly responseSchema?: JsonObject }> }
  | { readonly kind: "interrupt"; readonly value: JsonValue };

function decodeWaitingFrame(waiting: unknown, marker?: JsonValue): WaitingFrame | undefined {
  if (!isObject(waiting) || own(waiting, "kind") !== "interrupt" || !Object.hasOwn(waiting, "value")) return undefined;
  const value = waiting.value!;
  if (marker !== undefined) return decodeMarker(marker, value);
  if (isObject(value) && Object.keys(value).length === 2) {
    const when = own(value, "breakpoint"), node = own(value, "node");
    if ((when === "before" || when === "after") && typeof node === "string" && node !== "") return { kind: "breakpoint", when, node, path: [], nodes: [node] };
  }
  // The adapter sends a list only when several interrupts wait: a one-item list is one interrupt's own value.
  if (Array.isArray(value) && value.length > 1) {
    const items = value.map((item) => {
      if (!isObject(item) || Object.keys(item).length !== 2 || !Object.hasOwn(item, "value")) return undefined;
      const id = own(item, "id");
      return typeof id === "string" && id !== "" ? { id, value: item.value! } : undefined;
    });
    if (items.every((item) => item !== undefined) && new Set(items.map((item) => item.id)).size === items.length) return { kind: "interrupts", items };
  }
  return { kind: "interrupt", value };
}

// A marked frame: the marker alone decides (fail closed: an unreadable one is no pause, never a guess from the value).
function decodeMarker(marker: JsonValue, value: JsonValue): WaitingFrame | undefined {
  if (!isObject(marker)) return undefined;
  const kind = own(marker, "kind");
  if (kind === "breakpoint") {
    const when = own(marker, "breakpoint"), node = own(marker, "node");
    if ((when !== "before" && when !== "after") || typeof node !== "string" || node === "") return undefined;
    const where = breakpointWhere(marker, node);
    return where === undefined ? undefined : { kind: "breakpoint", when, node, ...where };
  }
  const listed = own(marker, "interrupts");
  if ((kind !== "interrupt" && kind !== "interrupts") || !Array.isArray(listed) || listed.length === 0) return undefined;
  // A single interrupt may come without an id (null or absent): then it is keyed by its checkpoint and answered bare.
  const first = listed[0];
  if (kind === "interrupt" && listed.length === 1 && isObject(first) && Object.hasOwn(first, "value") && (own(first, "id") ?? null) === null) {
    return { kind: "interrupt", value };
  }
  const items = listed.map((item) => {
    const id = isObject(item) ? own(item, "id") : undefined;
    // An optional answer schema; anything that is not a JSON object means no schema (it never fails the row).
    const schema = isObject(item) ? own(item, "responseSchema") : undefined;
    return isObject(item) && typeof id === "string" && id !== "" && Object.hasOwn(item, "value")
      ? { id, value: item.value!, ...(isObject(schema) ? { responseSchema: schema } : {}) } : undefined;
  });
  if (!items.every((item) => item !== undefined) || new Set(items.map((item) => item.id)).size !== items.length) return undefined;
  return (kind === "interrupt" ? items.length === 1 : items.length > 1) ? { kind: "interrupts", items } : undefined;
}

// A marked breakpoint may carry `ns` (the SDK namespace of the graph that paused: `name:task` segments, or a bare `name`;
// absent or empty at the root) and `nodes` (every matched node, bare names, including `node`; absent means `[node]`).
// A field that is present but malformed makes the marker unreadable.
function breakpointWhere(marker: JsonObject, node: string):
  { readonly path: readonly string[]; readonly nodes: readonly string[]; readonly listed?: true } | undefined {
  const ns = own(marker, "ns"), listed = own(marker, "nodes");
  const path: string[] = [];
  if (ns !== undefined) {
    if (!Array.isArray(ns)) return undefined;
    for (const segment of ns) {
      const name = typeof segment === "string" ? segment.split(":")[0] : "";
      if (name === "") return undefined;
      path.push(name!);
    }
  }
  let nodes: string[] = [node];
  if (listed !== undefined) {
    if (!Array.isArray(listed) || listed.length === 0 || !listed.every((item): item is string => typeof item === "string" && item !== "")
      || new Set(listed).size !== listed.length || !listed.includes(node)) return undefined;
    nodes = [...listed];
  }
  return { path, nodes, ...(listed === undefined ? {} : { listed: true as const }) };
}

/** The latest waiting step at a waiting checkpoint that is a bridged LangGraph pause, with its pauses. */
export function langGraphPausesAt(
  workflow: Pick<AgentWorkflow, "metadata"> | undefined, steps: readonly AgentWorkflowStepResult[], checkpoint: AgentWorkflowCheckpoint | undefined
): { readonly step: AgentWorkflowStepResult; readonly pauses: LangGraphPause[] } | undefined {
  if (checkpoint === undefined || checkpoint.phase !== "waiting") return undefined;
  const step = steps.filter((item) =>
    item.status === "waiting" && item.superstep === checkpoint.superstep && checkpoint.nextNodeIds.includes(item.nodeId)).at(-1);
  if (step === undefined) return undefined;
  const pauses = langGraphPauses(workflow, step.waiting, checkpoint.id, langGraphPauseMarker(checkpoint));
  return pauses.length === 0 ? undefined : { step, pauses };
}

/** The interrupt keys a bridged LangGraph run waits on at its waiting checkpoint (a breakpoint has none). */
export function langGraphInterruptKeys(
  workflow: Pick<AgentWorkflow, "metadata"> | undefined, steps: readonly AgentWorkflowStepResult[], checkpoint: AgentWorkflowCheckpoint | undefined
): string[] {
  return (langGraphPausesAt(workflow, steps, checkpoint)?.pauses ?? []).flatMap((pause) => (pause.kind === "interrupt" ? [pause.key] : []));
}

/**
 * The value the adapter resumes the pause with, from the answers the run's `workflowResumes` bag holds for the keys
 * this resume answered (`answered`) that are still pending at the checkpoint, joined with the update/goto of a
 * resumeRun command when `answered` lists the checkpoint's command key (langGraphCommandKey) and an interrupt() waits
 * there; undefined when there are none (the run resumes with its own input, as before).
 */
export function langGraphResumeValue(
  workflow: Pick<AgentWorkflow, "metadata"> | undefined, steps: readonly AgentWorkflowStepResult[],
  checkpoint: AgentWorkflowCheckpoint | undefined, metadata: JsonObject | undefined, answered: readonly string[]
): JsonValue | undefined {
  const at = langGraphPausesAt(workflow, steps, checkpoint);
  const bag = metadata === undefined ? undefined : own(metadata, "workflowResumes");
  if (at === undefined || !isObject(bag)) return undefined;
  const answers = at.pauses.flatMap((pause) => (pause.kind === "interrupt" && answered.includes(pause.key) && Object.hasOwn(bag, pause.key)
    ? [{ pause, answer: bag[pause.key]! }] : []));
  const commandKey = langGraphCommandKey(checkpoint!.id);
  const command = answered.includes(commandKey) ? own(bag, commandKey) : undefined;
  const steer = isObject(command) && at.pauses.some((pause) => pause.kind === "interrupt") ? steerOf(command) : undefined;
  if (answers.length === 0 && steer === undefined) return undefined;
  const single = answers.length === 1 && answers[0]!.pause.id === null ? answers[0]!.answer : undefined;
  if (steer !== undefined) {
    const resume = single !== undefined ? { resume: single } : answers.length === 0 ? {} : { resume_map: resumeMap(answers) };
    return { [ENVELOPE]: { ...resume, ...steer } };
  }
  if (single !== undefined) return isObject(single) && Object.hasOwn(single, ENVELOPE) ? { [ENVELOPE]: { resume: single } } : single;
  return { [ENVELOPE]: { resume_map: resumeMap(answers) } };
}

function resumeMap(answers: readonly { readonly pause: LangGraphPause; readonly answer: JsonValue }[]): JsonObject {
  return Object.fromEntries(answers.flatMap(({ pause, answer }) => (pause.kind !== "interrupt" || pause.id === null ? [] : [[pause.id, answer]])));
}

// Only a command's update and goto ever go with it: its answers are the pause keys' own entries.
function steerOf(command: JsonObject): JsonObject | undefined {
  const steer: JsonObject = {};
  for (const field of ["update", "goto"] as const) if (Object.hasOwn(command, field)) steer[field] = command[field]!;
  return Object.keys(steer).length === 0 ? undefined : steer;
}

/**
 * The keys the run's last answer-resume recorded (STUDIO_LANGGRAPH_ANSWERS), when it answered at `checkpointId` (any
 * checkpoint when omitted); undefined when none.
 */
export function recordedLangGraphAnswers(metadata: JsonObject | undefined, checkpointId?: string): string[] | undefined {
  const recorded = metadata === undefined ? undefined : own(metadata, STUDIO_LANGGRAPH_ANSWERS);
  if (!isObject(recorded) || (checkpointId !== undefined && own(recorded, "checkpointId") !== checkpointId)) return undefined;
  const keys = own(recorded, "keys");
  if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key): key is string => typeof key === "string")) return undefined;
  return keys;
}
