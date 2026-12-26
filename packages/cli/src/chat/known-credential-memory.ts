import type { MemoryStore } from "@omega/core";
import { valuesToMaskWhenSaving } from "../saved-text-masking.js"; import { isFixedMember } from "./fixed-member.js";
import { hiddenInNames, namingFields } from "../json-field-kinds.js";

/** A memory write refused because it contains a held credential (value-free message). */
export class KnownCredentialMemoryWriteRefusedError extends Error {
  constructor() {
    super("Memory write refused: it contains a known credential. Remove the credential before saving.");
    this.name = "KnownCredentialMemoryWriteRefusedError";
  }
}

/**
 * Chat's record-admission boundary, shared by slash remember, the model tool and conversation
 * writers. Check exact held credentials before put can capture an audit snapshot or publish a
 * record to retrieval. The store's existing pattern/PII gate still runs on admitted records.
 * Like the provenance wrapper, retain the connector's optional methods and their original receiver.
 */
export function withKnownCredentialMemoryWrites<S extends MemoryStore>(
  inner: S,
  env: NodeJS.ProcessEnv = process.env
): S {
  // The credential lookup reads a file. Records put at the same time still reach the store in the order of the calls.
  let earlier: Promise<unknown> = Promise.resolve();
  return new Proxy(inner, {
    get(target, property) {
      if (property === "put") {
        return async (
          record: Parameters<MemoryStore["put"]>[0],
          opts?: Parameters<MemoryStore["put"]>[1]
        ): ReturnType<MemoryStore["put"]> => {
          // Snapshot before the credential lookup awaits; scan and store the same strings, including
          // identities, tags, nested metadata and member names. Never redact an identity into another.
          const snapshot = structuredClone(record);
          const actor = opts !== undefined && Object.hasOwn(opts, "actor") ? opts.actor : undefined;
          const writeOptions = opts === undefined ? undefined : {
            ...opts,
            ...(actor !== undefined ? { actor: structuredClone(actor) } : {})
          };
          const before = earlier;
          const admitted = valuesToMaskWhenSaving(env).then(async (values) => {
            await before;
            if (containsKnownCredential(snapshot, values) || (writeOptions !== undefined && Object.hasOwn(writeOptions, "actor") && containsKnownCredential(writeOptions.actor, values))) {
              throw new KnownCredentialMemoryWriteRefusedError();
            }
            return { saved: target.put(snapshot, writeOptions) };
          });
          earlier = admitted.catch(() => before);
          return (await admitted).saved;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" && !isFixedMember(target, property) ? value.bind(target) : value;
    }
  });
}

function containsKnownCredential(value: unknown, values: readonly string[]): boolean {
  const seen = new Set<object>();
  const inNames = hiddenInNames(values);
  const isName = namingFields();
  const holds = (text: string, known: readonly string[]): boolean => known.some((secret) => secret.length > 0 && text.includes(secret));
  const found = (holder: unknown, name: string, item: unknown): boolean => {
    const named = isName(holder, name, item);
    if (typeof item === "string") return holds(item, named ? inNames : values);
    if (item === null || typeof item !== "object" || seen.has(item)) return false;
    seen.add(item);
    return Object.entries(item).some(([key, each]) => holds(key, values) || found(item, key, each));
  };
  return found(undefined, "", value);
}
