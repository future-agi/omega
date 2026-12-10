import { createHash } from "node:crypto";
import { canonicalJson } from "@omega/core";
import type { StudioInterrupt, StudioRunView } from "@omega/studio-protocol";
import { formQuestion, formSchema } from "./mcp-form-questions.js";
import type { McpRoundQuestion } from "./mcp-rounds.js";

export class RelayFault extends Error {
  constructor() { super("This workflow asked for input in a form this server cannot relay."); }
}
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const read = (value: unknown, key: string): unknown => object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
/** A relay key: 1-64 of A-Z a-z 0-9 _ . : - (a character check, not a RegExp decision; no-proto-reads regexp-decision). */
export function relayKeyValid(key: string): boolean {
  if (key.length < 1 || key.length > 64) return false;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46 || c === 58 || c === 45)) return false;
  }
  return true;
}
export const relayQuestionKey = (id: string, key: string) => `${createHash("sha256").update(id).digest("hex").slice(0, 16)}/${key}`;
export const isRelayQuestion = (question: McpRoundQuestion | undefined): question is McpRoundQuestion & { readonly relayKey: string } =>
  !!question && Object.hasOwn(question, "relayKey");

/** Validate the entire workflow-authored envelope before offering any question or minting state. */
export function relayQuestions(run: StudioRunView, wait: StudioInterrupt, pendingCount: number,
  snapshot?: readonly McpRoundQuestion[]): McpRoundQuestion[] | undefined {
  const input = read(wait, "input"), decisions = read(wait, "decisions");
  if (read(wait, "kind") !== "wait" || read(wait, "status") !== "pending" || read(wait, "answerSchema") !== null ||
    !Array.isArray(decisions) || decisions.length !== 1 || !Object.hasOwn(decisions, 0) || decisions[0] !== "answer" ||
    !object(input) || read(input, "type") !== "mcp_elicitation" || !Object.hasOwn(input, "requests")) return;
  const requests = read(input, "requests"), list = Array.isArray(requests);
  if ((!list && !object(requests)) || (list && (requests.length < 1 || requests.length > 20)) ||
    Object.keys(requests).length < 1 || Object.keys(requests).length > 20) throw new RelayFault();
  const entries = list ? Array.from({ length: requests.length }, (_, index) => {
    const item: unknown = Object.hasOwn(requests, index) ? requests[index] : undefined;
    return [read(item, "key"), item] as const;
  }) : Object.entries(requests);
  const keys = new Set<string>(); let bytes = 0;
  const parsed = entries.map(([key, item]) => {
    const message = read(item, "message"), mode = object(item) && Object.hasOwn(item, "mode") ? read(item, "mode") : "form";
    const requestedSchema = formSchema(read(item, list ? "requested_schema" : "requestedSchema"));
    if (typeof key !== "string" || !relayKeyValid(key) || keys.has(key) || typeof message !== "string" || !message.trim() ||
      message.length > 2000 || mode !== "form" || !requestedSchema) throw new RelayFault();
    keys.add(key); bytes += Buffer.byteLength(canonicalJson(requestedSchema), "utf8");
    if (bytes > 32_768) throw new RelayFault();
    return { key, message, requestedSchema };
  });
  // The envelope supplies the messages; the wait's reason is not a relay question.
  const form = formQuestion(run, { ...wait, reason: "Workflow input is required." });
  if (!form) return;
  // New pending branches do not rename an already-issued question during revalidation.
  const previous = snapshot?.find((question) => isRelayQuestion(question) && question.form.interruptId === form.interruptId);
  const prefixed = previous ? previous.key !== previous.relayKey : pendingCount > 1;
  return parsed.map(({ key, message, requestedSchema }) => ({
    key: prefixed ? relayQuestionKey(form.interruptId, key) : key, relayKey: key, interruptIds: [form.interruptId],
    form: { ...form, scalar: false, message, requestedSchema },
  }));
}
