/**
 * Memory admission policy for chat-controlled writes.
 *
 * Chat memory is recalled into later model turns, so instruction-shaped tool output must be refused
 * instead of merely annotated for review. The generic memory store keeps its less restrictive default;
 * this policy is specific to the chat admission boundary.
 */
import { FileMemoryStore, type MemoryStore } from "@omega/core";
import { createMemoryWriteGate, screenMemoryRecordFactWrite } from "@omega/memory";

export const CHAT_MEMORY_STORE_OPTIONS = {
  graph: true,
  writeGate: { blockOn: { poison: true } },
} as const;

/** Default durable store used by both line-mode chat and the TUI. */
export function createChatMemoryStore(filePath: string): FileMemoryStore {
  return new FileMemoryStore(filePath, CHAT_MEMORY_STORE_OPTIONS);
}

/**
 * Apply chat's stricter poison policy even to an injected store. Hosts commonly inject an
 * InMemoryMemoryStore in tests or embedding applications; configuring only the default FileMemoryStore
 * would leave those chat-controlled writes admitted.
 */
export function withChatMemoryWritePolicy<S extends MemoryStore>(inner: S): S {
  const gate = createMemoryWriteGate({ blockOn: { poison: true } });
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property === "put") {
        return (
          record: Parameters<MemoryStore["put"]>[0],
          opts?: Parameters<MemoryStore["put"]>[1],
        ): ReturnType<MemoryStore["put"]> =>
          target.put(screenMemoryRecordFactWrite(gate, record), opts);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as S;
}
