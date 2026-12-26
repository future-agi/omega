/**
 * Memory admission policy for chat-controlled writes.
 *
 * Chat memory is recalled into later model turns, so instruction-shaped tool output must be refused
 * instead of merely annotated for review. The generic memory store keeps its less restrictive default;
 * this policy is specific to the chat admission boundary.
 */
import { FileMemoryStore, type MemoryStore } from "@omega/core";
import { createMemoryWriteGate, screenMemoryRecordFactWrite } from "@omega/memory";
import { memoryFileHold, NoProjectMemory, ProjectMemoryFile, ReadOnlyMemoryFile } from "../project-memory-store.js";
import { chatHasNoProjectMemory, noteChatMemoryOpened } from "../user-data-migration.js"; import { isFixedMember } from "./fixed-member.js";
import { withBoundedConversationMemory } from "./conversation-memory-bound.js";

export const CHAT_MEMORY_STORE_OPTIONS = {
  graph: true,
  // No `automaticRecordLimit`: a chat never removes what somebody wrote, and a turn typed in the full screen is kept nowhere else in memory.
  // The file is rewritten as a whole on every write, so the log names a turn's records without a second copy of their text.
  automaticRecordLogText: false,
  writeGate: { blockOn: { poison: true } },
} as const;

/**
 * The durable store of one chat memory file, for line-mode chat and the TUI. `readBeforeTrust`: a clear-text file is read in a folder that is not trusted too.
 * `named`: the person gave the file with `--memory-store`, so one that came with the project is used.
 * A memory that could not be opened as the chat started, or whose workspace could not, is not used to the chat's end, also when it opens later.
 */
export function createChatMemoryStore(filePath: string, env: NodeJS.ProcessEnv = process.env, readBeforeTrust = false, named = false, options: ConstructorParameters<typeof FileMemoryStore>[1] = CHAT_MEMORY_STORE_OPTIONS): FileMemoryStore {
  options = withChatMemoryJournal(options, env); // OMEGA_MEMORY_JOURNAL=1 turns the journal on; CHAT_MEMORY_STORE_OPTIONS stays as it is
  if (chatHasNoProjectMemory(filePath, env)) return new NoProjectMemory(filePath, options);
  // A clear-text file git tracks is read, not written, in a trusted folder; before that a chat reads nothing from it.
  const hold = memoryFileHold(filePath, env);
  noteChatMemoryOpened(filePath, hold);
  if (named && hold === "came-with-project") return withBoundedConversationMemory(new FileMemoryStore(filePath, options)); // the upgrade says so, where the chat shows its lines
  return withBoundedConversationMemory(hold === undefined || hold === "came-with-project" || (hold === "folder-not-trusted" && !readBeforeTrust)
    ? new ProjectMemoryFile(filePath, env, options, named)
    : new ReadOnlyMemoryFile(filePath, options));
}

/**
 * Apply chat's stricter poison policy even to an injected store. Hosts commonly inject an
 * InMemoryMemoryStore in tests or embedding applications; configuring only the default FileMemoryStore
 * would leave those chat-controlled writes admitted. This gate is poison-only: the wrapped store still
 * owns secret and PII handling, including an explicit `writeGate: false` opt-out.
 */
export function withChatMemoryWritePolicy<S extends MemoryStore>(inner: S): S {
  const gate = createMemoryWriteGate({
    blockOn: { secrets: false, poison: true, contradictions: false, detectorErrors: true },
    redactSecrets: false,
    redactPii: false,
  });
  const store = withBoundedConversationMemory(inner);
  return new Proxy(store, {
    get(target, property, receiver) {
      // Chat currently writes durable records through `put`; putExact/update/restore are not
      // exposed by chat. If a future chat path adds one of those mutations, screen it here too.
      if (property === "put") {
        return async (
          record: Parameters<MemoryStore["put"]>[0],
          opts?: Parameters<MemoryStore["put"]>[1],
        ): Promise<Awaited<ReturnType<MemoryStore["put"]>>> =>
          target.put(screenMemoryRecordFactWrite(gate, record), opts);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" && !isFixedMember(target, property)
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as S;
}

/** The environment variable that turns on the chat memory store's journal (`FileMemoryStoreOptions.journal`): `1` or `true`. Off when unset. */
export const CHAT_MEMORY_JOURNAL_ENV = "OMEGA_MEMORY_JOURNAL";

/**
 * `options` with `journal: true` when {@link CHAT_MEMORY_JOURNAL_ENV} asks for it and the options do not say otherwise; otherwise `options`
 * itself, so a chat that does not ask opens its store with exactly the options it was given.
 */
export function withChatMemoryJournal(
  options: ConstructorParameters<typeof FileMemoryStore>[1],
  env: NodeJS.ProcessEnv,
): ConstructorParameters<typeof FileMemoryStore>[1] {
  const asked = Object.hasOwn(env, CHAT_MEMORY_JOURNAL_ENV) ? env[CHAT_MEMORY_JOURNAL_ENV]?.trim().toLowerCase() : undefined;
  if (asked !== "1" && asked !== "true") return options;
  if (options !== undefined && Object.hasOwn(options, "journal")) return options;
  return { ...options, journal: true };
}
