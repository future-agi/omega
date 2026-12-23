import type { MemoryStore } from "@omega/core";
import { knownSecretValues } from "../connect/known-secret-values.js"; import { isFixedMember } from "./fixed-member.js";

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
          const values = await knownSecretValues(env);
          if (containsKnownCredential(snapshot, values) || (writeOptions !== undefined && Object.hasOwn(writeOptions, "actor") && containsKnownCredential(writeOptions.actor, values))) {
            throw new KnownCredentialMemoryWriteRefusedError();
          }
          return target.put(snapshot, writeOptions);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" && !isFixedMember(target, property) ? value.bind(target) : value;
    }
  });
}

function containsKnownCredential(value: unknown, values: readonly string[], seen = new Set<object>()): boolean {
  if (typeof value === "string") return values.some((secret) => secret.length > 0 && value.includes(secret));
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  return Object.entries(value).some(([key, item]) =>
    containsKnownCredential(key, values, seen) || containsKnownCredential(item, values, seen)
  );
}
