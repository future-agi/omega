// The LangGraph Command a resume form builds, pure: one concern. It goes on the resume route, the one that takes a
// Command (`{ checkpointId, command: { resume, goto, update } }`, studio-protocol run.ts), never on resolve. What that
// route takes from every LangGraph entry: goto as node names, update as an object. Sends ({ node, input }) and key-value
// pairs ([[key, value], ...], order kept and duplicate keys allowed, as LangGraph applies them in order: the server
// refuses a repeated key on a channel without a reducer, in its own words) are the bridge's send-pairs-v1 contract,
// offered only where the entry advertises `commandInput: "send-pairs-v1"`. Goto names __start__ and __end__ never.
// A field that is not valid JSON is one plain problem and nothing is built.

import { STUDIO_GRAPH_COMMAND_INPUT_FIELD, STUDIO_GRAPH_COMMAND_INPUT_SEND_PAIRS, STUDIO_GRAPH_GENERIC_NODE_KIND, type StudioGraphDocument, type StudioInterrupt, type StudioResumeRequest } from "@omega/studio-protocol/client";
import type { Json } from "../state/json-patch.js";

/** The entry's own field (its describe's, on its graph document) naming the Command input it takes. */
export const COMMAND_INPUT_FIELD = STUDIO_GRAPH_COMMAND_INPUT_FIELD;
/** The value that says the entry takes Send targets and update pairs; any other value counts as absent. */
export const COMMAND_INPUT_SEND_PAIRS = STUDIO_GRAPH_COMMAND_INPUT_SEND_PAIRS;
/** The most items the resume route's goto takes, Sends included (studio-protocol run.ts STUDIO_COMMAND_GOTO_NAMES_MAX). */
export const COMMAND_GOTO_MAX = 256;
/** The longest node name goto takes (studio-protocol run.ts STUDIO_COMMAND_GOTO_NAME_MAX). */
export const COMMAND_GOTO_NAME_MAX = 120;
/** Words for an answer with a Command the run took: it is not offered again while the run carries on. */
export const COMMAND_SENT_WORDS = "Answer sent with the Command. The run carries on from here.";

/** The Command's nodes to run next. */
export const COMMAND_GOTO = "goto";
/** The Command's state write. */
export const COMMAND_UPDATE = "update";
/** A Send's target node. */
export const SEND_NODE = "node";
/** A Send's input for that node (the key is `input`, never `arg`). */
export const SEND_INPUT = "input";

export interface GotoDraft {
  /** A Send to the node with an input, rather than the node by name. */
  readonly send: boolean;
  readonly node: string;
  /** The Send's input as typed (JSON). */
  readonly arg: string;
}

export interface PairDraft {
  readonly key: string;
  /** The value as typed (JSON). */
  readonly value: string;
}

export interface CommandDraft {
  readonly goto: readonly GotoDraft[];
  /** Update as key-value pairs (`rows`) rather than an object (`object`). */
  readonly pairs: boolean;
  /** The update object as typed (JSON); blank sends no update. */
  readonly object: string;
  readonly rows: readonly PairDraft[];
}

/**
 * A built Command's goto and update. An interface (no index signature), so it is never a tool call's edits: passing it
 * where edits go does not compile.
 */
export interface LangGraphCommandInput {
  readonly goto?: string | readonly Json[];
  readonly update?: { readonly [key: string]: Json } | readonly Json[];
}
/** `command` undefined: neither goto nor update was set, so the answer goes as an ordinary decision. */
export type BuiltCommand = { readonly ok: true; readonly command: LangGraphCommandInput | undefined } | { readonly ok: false; readonly problem: string };

export function emptyCommandDraft(): CommandDraft {
  return { goto: [], pairs: false, object: "", rows: [] };
}

function parsed(text: string): { readonly ok: true; readonly value: Json } | { readonly ok: false } {
  try { return { ok: true, value: JSON.parse(text) as Json }; } catch { return { ok: false }; }
}

const isObject = (value: Json): value is { readonly [key: string]: Json } => value !== null && typeof value === "object" && !Array.isArray(value);

/** A name that the state does not have ends the run at the graph, so it is said here, with the names there are. */
function unknownNames(keys: readonly string[], names: readonly string[] | undefined): string | undefined {
  const unknown = names === undefined ? [] : [...new Set(keys.filter((key) => !names.includes(key)))];
  if (names === undefined || unknown.length === 0) return undefined;
  return `This graph's state has no ${unknown.join(" and no ")}. ${names.length === 0 ? "It has no names to update." : `It has ${names.slice(0, 20).join(", ")}${names.length > 20 ? ", …" : ""}.`}`;
}

/**
 * The Command to send with the answer (undefined when nothing was set), or the one problem that stops it. `nodes`,
 * when given, are the nodes goto can name now: a choice no longer among them is not sent. `names`, when known, are those
 * of the graph's state.
 */
export function buildCommand(draft: CommandDraft, nodes?: readonly string[], names?: readonly string[]): BuiltCommand {
  const fields: Record<string, Json> = {};
  if (draft.goto.length > COMMAND_GOTO_MAX) return { ok: false, problem: `Go to at most ${COMMAND_GOTO_MAX} nodes.` };
  if (draft.goto.length > 0) {
    const goto: Json[] = [];
    for (const entry of draft.goto) {
      if (entry.node === "" || (nodes !== undefined && !nodes.includes(entry.node))) return { ok: false, problem: "Choose the node to go to." };
      if (entry.node.length > COMMAND_GOTO_NAME_MAX) return { ok: false, problem: `A node name to go to has at most ${COMMAND_GOTO_NAME_MAX} characters.` };
      if (!entry.send) { goto.push(entry.node); continue; }
      const arg = parsed(entry.arg);
      if (!arg.ok) return { ok: false, problem: `The input sent to ${entry.node} is not valid JSON.` };
      goto.push({ [SEND_NODE]: entry.node, [SEND_INPUT]: arg.value });
    }
    fields[COMMAND_GOTO] = goto;
  }
  if (draft.pairs && draft.rows.length > 0) {
    const pairs: Json[] = [];
    for (const row of draft.rows) {
      const key = row.key.trim();
      if (key === "") return { ok: false, problem: "Each update pair needs a key." };
      const value = parsed(row.value);
      if (!value.ok) return { ok: false, problem: `The value for ${key} is not valid JSON.` };
      pairs.push([key, value.value]);
    }
    const unknown = unknownNames(draft.rows.map((row) => row.key.trim()), names);
    if (unknown !== undefined) return { ok: false, problem: unknown };
    fields[COMMAND_UPDATE] = pairs;
  }
  if (!draft.pairs && draft.object.trim() !== "") {
    const value = parsed(draft.object);
    if (!value.ok || !isObject(value.value)) return { ok: false, problem: "The update is not a JSON object." };
    const unknown = unknownNames(Object.keys(value.value), names);
    if (unknown !== undefined) return { ok: false, problem: unknown };
    // An empty object writes nothing, so it sends no update.
    if (Object.keys(value.value).length > 0) fields[COMMAND_UPDATE] = value.value;
  }
  return { ok: true, command: Object.keys(fields).length === 0 ? undefined : fields as LangGraphCommandInput };
}

/** Whether the entry advertises Send targets and update pairs (an own field of its graph document). */
export function commandSendPairsOf(graph: StudioGraphDocument | undefined): boolean {
  return graph !== undefined && Object.hasOwn(graph, COMMAND_INPUT_FIELD)
    && (graph as unknown as Readonly<Record<string, unknown>>)[COMMAND_INPUT_FIELD] === COMMAND_INPUT_SEND_PAIRS;
}

/** A pause key of an interrupt() that has an id: its answer goes in a resume map under that id. */
const ID_KEY = "langgraph:id:";

/**
 * The resume of the interrupt's run with the answer and the Command, at the checkpoint the interrupt waits at: the
 * bare answer for an interrupt() without an id, or `{ [id]: answer }` for one with an id (as an answer is sent).
 */
export function resumeRequestFor(interrupt: Pick<StudioInterrupt, "checkpointId" | "key">, answer: Json, command: LangGraphCommandInput): StudioResumeRequest {
  const resume = interrupt.key.startsWith(ID_KEY) ? { [interrupt.key.slice(ID_KEY.length)]: answer } : answer;
  // Sends and pairs reach here only where the entry advertised them; the protocol type names today's shapes.
  return { checkpointId: interrupt.checkpointId, command: { resume, ...command } as NonNullable<StudioResumeRequest["command"]> };
}

/**
 * One resume of the run that answers several interrupts together, each under its own id in `command.resume`, with the Command.
 * Undefined when an interrupt has no id of its own (a map needs ids), or when they wait at different checkpoints.
 */
export function resumeManyRequestFor(interrupts: readonly Pick<StudioInterrupt, "checkpointId" | "key" | "id">[], answers: ReadonlyMap<string, Json>,
  command: LangGraphCommandInput): StudioResumeRequest | undefined {
  const first = interrupts[0];
  if (first === undefined || interrupts.some((item) => !item.key.startsWith(ID_KEY) || item.checkpointId !== first.checkpointId)) return undefined;
  const resume: { [key: string]: Json } = {};
  for (const item of interrupts) resume[item.key.slice(ID_KEY.length)] = answers.get(item.id) ?? null;
  return { checkpointId: first.checkpointId, command: { resume, ...command } as NonNullable<StudioResumeRequest["command"]> };
}

const reserved = (id: string) => id === "__start__" || id === "__end__";

/**
 * The nodes a LangGraph Command can go to: the native graph's own root steps (as breakpoints take them). Undefined for
 * an entry that is not a LangGraph bridge, which gets no Command editor; empty for a bridge whose graph is not described.
 */
export function commandNodesOf(graph: Pick<StudioGraphDocument, "kind" | "nodes"> | undefined): readonly string[] | undefined {
  if (graph === undefined || !Object.hasOwn(graph, "kind") || graph.kind !== "bridge") return undefined;
  const root = (Object.hasOwn(graph, "nodes") ? graph.nodes : []).filter((node) => node.parentId === null);
  const described = root.length > 0 && root.every((node) => reserved(node.id) || node.kind === STUDIO_GRAPH_GENERIC_NODE_KIND);
  return described ? root.filter((node) => !reserved(node.id)).map((node) => node.id) : [];
}
