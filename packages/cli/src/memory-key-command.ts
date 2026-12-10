/**
 * `omega memory key export`: print the data key that seals a file memory store at rest (base64, one line).
 *
 * A file store is encrypted by default, with a key kept in a keyfile beside it (`<store>.key`). Without that key the
 * store cannot be read, so back the key up apart from the store. The key is a secret: the command writes it to stdout
 * and nowhere else; keep it out of logs and shell history. It never creates a key: a store that has none yet (nothing
 * was written) is refused, and a store written with `encryption: false` has none to export.
 */
import { FileMemoryStore } from "@omega/core";
import { requestsHelp } from "./cli-command-help.js";
import { MEMORY_KEY_EXPORT_USAGE } from "./memory-key-usage.js";
import type { MemoryCommandIo } from "./memory-command.js";

const DEFAULT_STORE = ".omega/memory.json";

/** Run `omega memory key <subcommand>`; only `export` exists. */
export async function memoryKeyCommand(args: string[], io: MemoryCommandIo): Promise<number> {
  if (requestsHelp(args)) {
    io.stdout.write(`Usage:\n  ${MEMORY_KEY_EXPORT_USAGE}\n\nPrints the base64 data key that seals a file memory store at rest. Losing the key loses the store: keep a copy apart from it. The key is a secret.\n`);
    return 0;
  }
  const [subcommand, ...rest] = args;
  if (subcommand !== "export") {
    throw new Error(`omega memory key takes the subcommand export. Usage: ${MEMORY_KEY_EXPORT_USAGE}`);
  }
  let store = DEFAULT_STORE;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--store") {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`--store needs a path. Usage: ${MEMORY_KEY_EXPORT_USAGE}`);
      store = value;
      index += 1;
    } else {
      throw new Error(`omega memory key export takes --store, not ${arg}. Usage: ${MEMORY_KEY_EXPORT_USAGE}`);
    }
  }
  io.stdout.write(`${await new FileMemoryStore(store).exportEncryptionKey()}\n`);
  return 0;
}
