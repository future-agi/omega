// The turns of an Omega agent run as LangGraph chat clients read them: a state read adds `messages` (the user turns of the run's input
// and the agent's answer, after the turns of the thread's earlier runs when the caller gives them) beside the Omega fields, which stay as they are. Edits recorded at a checkpoint change its projected messages by id and role.
// A state that is not an Omega workflow run's (a bridge graph's,
// whose native values the LangGraph-wire mount sends), one that has its own `messages`, and one no agent has answered are returned as they
// are. The agent's answer has the id its streamed message frames carry (the agent run's id), so a client that merges the stream
// into the state keeps one message.
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "@omega/studio-protocol";

type Json = Record<string, JsonValue>;
const isRecord = (value: JsonValue | undefined): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const TYPES: Readonly<Record<string, string>> = { human: "human", user: "human", ai: "ai", assistant: "ai", system: "system" };

/**
 * An agent step's output: the run's id, its agent and its text. An output a command wraps (a tool's goto or update, a handoff:
 * `{ omegaCommand: { update: <the output> } }`) is read through the wrapper.
 */
export function agentAnswerOf(output: JsonValue | undefined): { readonly id: string; readonly content: string } | undefined {
  if (isRecord(output) && isRecord(output.omegaCommand) && !Object.hasOwn(output, "agentId")) return agentAnswerOf(output.omegaCommand.update);
  return isRecord(output) && typeof output.id === "string" && typeof output.agentId === "string" && typeof output.content === "string"
    ? { id: output.id, content: output.content } : undefined;
}

/** A turn the state gives; `generated` marks an id made from the input's position, not one the client sent. */
interface Turn { readonly message: Json; readonly generated: boolean }

// Only the projected message goes on the wire. Keep the source of a composed id while assembling
// a conversation so a state write can store its parts without parsing a client-supplied id.
const composedIds = new WeakMap<Json, { id: string; scope: string; kind: "generated" | "collision" }>();

function userTurns(input: JsonValue | undefined): Turn[] {
  if (typeof input === "string") return input === "" ? [] : [{ message: { type: "human", content: input, id: "input-0" }, generated: true }];
  if (!isRecord(input) || !Array.isArray(input.messages)) return [];
  const turns: Turn[] = [];
  input.messages.forEach((entry, index) => {
    if (!isRecord(entry) || (typeof entry.content !== "string" && !Array.isArray(entry.content))) return;
    const type = TYPES[String(entry.type ?? entry.role)];
    if (type === undefined) return;
    turns.push({ message: { type, content: entry.content, id: typeof entry.id === "string" ? entry.id : `input-${index}` }, generated: typeof entry.id !== "string" });
  });
  return turns;
}

/** The node whose agent answered last: the latest succeeded step that holds an agent output, else the last node that does. */
function lastAnswer(nodes: Json, steps: JsonValue | undefined): { readonly id: string; readonly content: string } | undefined {
  if (Array.isArray(steps)) {
    const ordered = steps.filter(isRecord).filter((step) => step.status === "succeeded" && typeof step.nodeId === "string")
      .map((step, index) => ({ nodeId: step.nodeId as string, order: typeof step.superstep === "number" ? step.superstep : 0, index }))
      .sort((left, right) => left.order - right.order || left.index - right.index);
    for (const step of ordered.reverse()) {
      const answer = agentAnswerOf(nodes[step.nodeId]);
      if (answer !== undefined && answer.content !== "") return answer;
    }
  }
  for (const key of Object.keys(nodes).reverse()) {
    const answer = agentAnswerOf(nodes[key]);
    if (answer !== undefined && answer.content !== "") return answer;
  }
  return undefined;
}

/**
 * The conversation so far with one more run's turns, as LangGraph's add_messages keeps it: in order, and a message whose id is already
 * there is the same message, so it is not added twice (a resumed or joined run gives the same answer id). A user turn whose id the
 * input position made (`input-0`) carries the run's id as a prefix, so a thread keeps the id whatever runs came before it. A message
 * whose id an earlier message of another kind holds (a user turn that reuses an answer's id) is a different message: it is added
 * under the run's id as a prefix.
 */
function mergeTurns(before: readonly Json[], turns: readonly Turn[], scope: string | undefined): Json[] {
  const merged = [...before];
  const held = new Map<JsonValue | undefined, JsonValue | undefined>(merged.map((message) => [message.id, message.type]));
  for (const { message, generated } of turns) {
    let id: JsonValue | undefined = generated && scope !== undefined ? `${scope}:${String(message.id)}` : message.id;
    if (held.has(id)) {
      if (held.get(id) === message.type || scope === undefined) continue;
      id = `${scope}:${String(id)}`;
      if (held.has(id)) continue;
    }
    held.set(id, message.type);
    const projected = id === message.id ? message : { ...message, id: id as JsonValue };
    if (projected !== message && scope !== undefined) {
      composedIds.set(projected, { id: String(message.id), scope, kind: generated ? "generated" : "collision" });
    }
    merged.push(projected);
  }
  return merged;
}

function ownTurns(run: Json): Turn[] | undefined {
  if (!isRecord(run.nodes)) return undefined;
  const answer = lastAnswer(run.nodes, run.steps);
  if (answer === undefined) return undefined;
  return [...userTurns(run.input), { message: { type: "ai", content: answer.content, id: answer.id }, generated: false }];
}

/** Explicit message edits on the fork's finished step, separate from a node's own message payload. */
export const CHAT_EDITS = "studioChatMessageEdits";

export const CHAT_SCOPE = "studioChatInputScope";

/** Forks reuse the edited input. Its scope survives even if the parent links are pruned. */
export function chatInputScope(run: Json, fallback?: string): string | undefined {
  if (Array.isArray(run.steps)) for (const step of run.steps) {
    if (isRecord(step) && isRecord(step.metadata) && typeof step.metadata[CHAT_SCOPE] === "string") return step.metadata[CHAT_SCOPE];
  }
  return fallback;
}

// Thread copy renames exact string values. The scope and the local id therefore travel as separate fields.
export const chatEditKey = (edit: Json): string => JSON.stringify([edit.kind, edit.scope, edit.id, edit.type]);

export function hasExplicitChatEdit(patch: JsonValue[]): boolean {
  return userTurns({ messages: patch }).some(({ generated }) => !generated);
}

export function matchingChatEdits(messages: readonly JsonValue[], patch: JsonValue[]): Json[] {
  const current = new Map(messages.filter(isRecord).map(message => [message.id, message]));
  const changed = new Map<string, Json>();
  for (const { message, generated } of userTurns({ messages: patch })) {
    const source = current.get(message.id);
    if (generated || !source || source.type !== message.type) continue;
    const edit = { ...message, ...(composedIds.get(source) ?? { kind: "exact" }) };
    const key = chatEditKey(edit);
    if (isDeepStrictEqual(source.content, message.content)) changed.delete(key);
    else changed.set(key, edit);
  }
  return [...changed.values()];
}

function editedTurns(run: Json, messages: Json[]): Json[] {
  if (!Array.isArray(run.steps)) return messages;
  let positions: Map<string, number> | undefined;
  for (const step of run.steps) {
    if (!isRecord(step) || !isRecord(step.metadata)) continue;
    const edits = step.metadata[CHAT_EDITS];
    if (!Array.isArray(edits)) continue;
    if (!positions) {
      positions = new Map();
      for (const [index, message] of messages.entries()) {
        positions.set(chatEditKey(message), index); // Edits written with only an id and role.
        positions.set(chatEditKey({ ...message, ...(composedIds.get(message) ?? { kind: "exact" }) }), index);
      }
    }
    for (const edit of edits) {
      if (!isRecord(edit) || typeof edit.id !== "string" || (typeof edit.content !== "string" && !Array.isArray(edit.content))) continue;
      const at = positions.get(chatEditKey(edit));
      if (at === undefined) continue;
      const original = messages[at]!;
      const updated = { ...original, content: edit.content };
      const composed = composedIds.get(original);
      if (composed) composedIds.set(updated, composed);
      messages[at] = updated;
    }
  }
  return messages;
}

/** What one earlier run of a thread adds to the conversation: its turns merged after `before` (unchanged when it has none). */
export function addRunTurns(before: readonly JsonValue[], state: JsonValue | undefined | null, scope: string): JsonValue[] {
  if (!isRecord(state as JsonValue) || Object.hasOwn(state as Json, "messages")) return [...before];
  const turns = ownTurns(state as Json);
  return turns === undefined ? [...before] : editedTurns(state as Json, mergeTurns(before as readonly Json[], turns, chatInputScope(state as Json, scope)));
}

/** `prior` is the conversation the thread's earlier runs made; the run's turns follow it. `scope` is the run's id. */
export function withChatMessages<T extends JsonValue | undefined | null>(state: T, prior: readonly JsonValue[] = [], scope?: string): T {
  if (!isRecord(state as JsonValue) || Object.hasOwn(state as Json, "messages")) return state;
  const run = state as Json;
  const turns = ownTurns(run);
  if (turns === undefined) return state;
  const messages = editedTurns(run, mergeTurns(prior as readonly Json[], turns, chatInputScope(run, scope)));
  // The scope is projection bookkeeping; a no-values state write must not change the projected values.
  const steps = Array.isArray(run.steps) && run.steps.some(step => isRecord(step) && isRecord(step.metadata) && Object.hasOwn(step.metadata, CHAT_SCOPE))
    ? run.steps.map(step => {
      if (!isRecord(step) || !isRecord(step.metadata) || !Object.hasOwn(step.metadata, CHAT_SCOPE)) return step;
      const { [CHAT_SCOPE]: _scope, ...metadata } = step.metadata;
      const { metadata: _stored, ...rest } = step;
      return Object.keys(metadata).length === 0 ? rest : { ...rest, metadata };
    }) : undefined;
  return { ...run, ...(steps === undefined ? {} : { steps }), messages } as unknown as T;
}

/** Whether the state would get `messages` from an agent's answer (so a caller reads the thread's earlier runs only then). */
export function hasChatTurns(state: JsonValue | undefined | null): boolean {
  return isRecord(state as JsonValue) && !Object.hasOwn(state as Json, "messages") && ownTurns(state as Json) !== undefined;
}
