import { createHash } from "node:crypto";
import { canonicalJson } from "@omega/core";
import type { StudioInterrupt, StudioRunView } from "@omega/studio-protocol";
import { formQuestion, type McpFormQuestion } from "./mcp-form-questions.js";
import { toolQuestion } from "./mcp-tool-review.js";
import { RelayFault, relayQuestions } from "./mcp-relay.js";

export interface McpRoundQuestion {
  readonly key: string;
  readonly interruptIds: string[];
  readonly form: McpFormQuestion;
  /** Own workflow key; key is its client-facing (possibly prefixed) counterpart. */
  readonly relayKey?: string;
}
const hash = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const jsonNodes = (value: unknown): number => value === null || typeof value !== "object" ? 1
  : 1 + (Array.isArray(value) ? value : Object.values(value)).reduce((sum: number, item) => sum + jsonNodes(item), 0);
export const roundId = (questions: readonly McpRoundQuestion[]) => hash(questions.map(({ key }) => key).sort());

/** All-or-none conversion; keys describe questions, while the snapshot still binds concrete interrupts. */
export function roundQuestions(run: StudioRunView, interrupts: readonly StudioInterrupt[] | undefined,
  invalidState: () => Error, cap = 20, snapshot?: readonly McpRoundQuestion[]): McpRoundQuestion[] | undefined {
  if ((Object.hasOwn(run, "approvals") && run.approvals?.length) || !interrupts?.length) return;
  if (!["id", "entryId"].every((key) => Object.hasOwn(run, key)) || interrupts.some((row) => !row ||
    ["id", "status", "runId", "entryId", "kind", "nodeId"].some((key) => !Object.hasOwn(row, key)))) return;
  const groups = new Map<string, McpRoundQuestion>(), identities = new Map<string, string>(), waits = new Set<string>();
  // Parse all relay envelopes first, including those after an unsupported ordinary interrupt.
  const relays = new Map(interrupts.map((row) => [row, relayQuestions(run, row, interrupts.length, snapshot)]));
  const relayForms = [...relays.values()].flatMap((questions) => questions ?? []);
  // A round's relayed text (messages and schemas) is bounded so its continuation binding, which also keeps the
  // call's arguments, stays inside the store's 64 KiB limit.
  if (Number.isFinite(cap) && relayForms.reduce((bytes, question) => bytes +
    Buffer.byteLength(canonicalJson([question.form.message, question.form.requestedSchema])), 0) > 16_384) throw new RelayFault();
  // The continuation store also bounds a binding's JSON nodes (mcp-continuation.ts), and a relayed schema is kept twice
  // (the call's arguments and the question): bound the relayed nodes well inside it, so a valid round always mints.
  if (Number.isFinite(cap) && relayForms.reduce((nodes, question) => nodes + jsonNodes(question.form.requestedSchema), 0) > 1_024) throw new RelayFault();
  // Rechecking an issued round: its own keys stand; a later question that collides with one is asked next round.
  const revalidating = snapshot !== undefined;
  if (new Set(interrupts.map(({ id }) => id)).size !== interrupts.length) return;
  for (const interrupt of [...interrupts].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    if (interrupt.status !== "pending" || interrupt.runId !== run.id || interrupt.entryId !== run.entryId) return;
    // A wait node has one pending row; duplicated upstream rows are not two parallel waits.
    if (interrupt.kind === "wait") { if (waits.has(interrupt.nodeId)) return; waits.add(interrupt.nodeId); }
    const relay = relays.get(interrupt);
    if (relay) {
      for (const question of relay) {
        const taken = groups.get(question.key);
        if (taken && (!revalidating || taken.relayKey !== undefined)) throw invalidState();
        groups.set(question.key, question);
      }
      continue;
    }
    const form = interrupt.kind === "tool" ? toolQuestion(interrupt) : formQuestion(run, interrupt);
    if (!form) return;
    const identity = interrupt.kind === "tool"
      ? { toolName: interrupt.tool!.toolName, callId: interrupt.tool!.callId, args: interrupt.input }
      // The answer's native shape is part of the identity: a scalar wait gets the bare value, a form wait the object.
      : { message: form.message, requestedSchema: form.requestedSchema, scalar: form.scalar };
    const key = `${interrupt.kind === "tool" ? "review" : "question"}-${hash(identity).slice(0, 16)}`;
    const existing = groups.get(key), text = canonicalJson(identity);
    if (existing) {
      if (revalidating && existing.relayKey !== undefined) continue;
      if (interrupt.kind === "tool" || identities.get(key) !== text) throw invalidState();
      existing.interruptIds.push(interrupt.id);
    } else {
      identities.set(key, text);
      groups.set(key, { key, interruptIds: [interrupt.id], form });
    }
  }
  // Bound distinct questions after deduplication; never offer a partial oversized round.
  if (groups.size > cap) throw relayForms.length ? new RelayFault() : invalidState();
  return [...groups.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}
