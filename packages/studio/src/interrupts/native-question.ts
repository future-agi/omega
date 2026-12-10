// Does the bridged agent's native thread still hold the question a person is answering? An answer-resume cut off before
// Studio settled it may or may not have reached the graph; the native thread's pending interrupt ids tell. The read is the
// bridge app's own (`readBridgePendingInterrupts`, offered when the entry advertises `pendingInterrupts: "head-v1"`); ids
// are compared, never text, and only at the native head the run is resuming from: a LangGraph interrupt id comes from the
// task namespace, so a node that interrupts again (a later loop turn, a replay) can carry the same id for a NEW question.
// Anything Studio cannot read is `unreadable`, and the caller keeps its refusal.
import { ownField } from "../own-fields.js";

/** The app method as the adapter offers it (the adapter owns it; this is only the shape Studio reads). */
export interface BridgePendingInterruptsApp {
  readonly readBridgePendingInterrupts?: (threadId: string) => Promise<unknown>;
}

export type NativeQuestion = "pending" | "moved" | "busy" | "failed" | "unreadable";

const PREFIX = "langgraph:id:";
const MAX_IDS = 64;

/** How long the native read may take before it counts as unreadable; a test shortens it. */
export const nativeReadSettings = { deadlineMs: 5_000 };

export async function nativeQuestionState(
  app: BridgePendingInterruptsApp | undefined, workflowMetadata: unknown, threadId: string, rowKey: string,
  expectedHead: string | undefined
): Promise<NativeQuestion> {
  if (app === undefined || !rowKey.startsWith(PREFIX) || rowKey.length === PREFIX.length) return "unreadable";
  if (workflowMetadata === null || typeof workflowMetadata !== "object" || ownField(workflowMetadata, "bridgePendingInterrupts") !== "head-v1") return "unreadable";
  const read = Object.hasOwn(app, "readBridgePendingInterrupts") ? app.readBridgePendingInterrupts : undefined;
  if (typeof read !== "function") return "unreadable";
  let result: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A read that never settles must not hold the run's action admission: past the deadline it is unreadable.
    const deadline = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), nativeReadSettings.deadlineMs); });
    result = await Promise.race([Promise.resolve().then(() => read.call(app, threadId)), deadline]);
  } catch { return "unreadable"; } finally { if (timer !== undefined) clearTimeout(timer); }
  if (result === TIMED_OUT) return "unreadable";
  // The answer is data from outside: any throw while reading its shape (a hostile getter) is doubt, never a crash.
  try { return interpret(result, rowKey, expectedHead); } catch { return "unreadable"; }
}

function interpret(result: unknown, rowKey: string, expectedHead: string | undefined): NativeQuestion {
  if (result === null || typeof result !== "object") return "unreadable";
  const status = ownField(result, "status");
  if (status === "busy") return "busy";
  // Transport errors and unexpected replies: the person can simply try again.
  if (status === "failed" || status === "invalid") return "failed";
  if (status !== undefined) return "unreadable";
  const ids = ownField(result, "interruptIds");
  // A sparse list is no list of ids: every index must hold a string.
  if (!Array.isArray(ids) || ids.length > MAX_IDS || ids.length !== Object.keys(ids).length || !ids.every((id) => typeof id === "string")) return "unreadable";
  const head = ownField(result, "checkpointId");
  // The head is the fence: the adapter's resume takes no expected head, so this check is the only thing that stops an
  // answer from reaching a later question with the same id. No head on either side is doubt, never a guess.
  if (typeof head !== "string" || head === "" || expectedHead === undefined) return "unreadable";
  return head === expectedHead && ids.includes(rowKey.slice(PREFIX.length)) ? "pending" : "moved";
}

const TIMED_OUT = Symbol("native read timed out");

/** The newest native id among the checkpoints up to (and including) the one being continued; none when it is not among them. */
export function newestNativeHead<T extends { readonly id: string }>(checkpoints: readonly T[], upToId: string, nativeId: (checkpoint: T) => string | undefined): string | undefined {
  const at = checkpoints.findIndex((item) => item.id === upToId);
  if (at < 0) return undefined;
  for (let index = at; index >= 0; index -= 1) {
    const id = nativeId(checkpoints[index]!);
    if (id !== undefined) return id;
  }
  return undefined;
}
