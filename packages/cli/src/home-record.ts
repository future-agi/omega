/** Small private records in the Omega home: one JSON file each, replaced as a whole while its lock is held. */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withFileLockSync } from "@omega/core";
/** `absent` when there is no such file, `undefined` for a file that is there and cannot be read. */
export function readHomeRecord<T>(
  file: string,
  parse: (value: Readonly<Record<string, unknown>>) => T | undefined,
  absent: T,
): T | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? absent : undefined;
  }
  try {
    const value = JSON.parse(text) as Record<string, unknown> | null;
    return value === null || typeof value !== "object" ? undefined : parse(value);
  } catch {
    return undefined;
  }
}
/** Replace the record by what `next` makes of it; `undefined` leaves it as it is. Throws when it cannot be written. */
export function changeHomeRecord(file: string, next: () => object | undefined): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const replace = (): void => {
    const value = next();
    if (value === undefined) return;
    const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, file);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  };
  // Nothing kept here is worth a long wait at the start of a chat.
  withFileLockSync(`${file}.lock`, replace, { timeoutMs: 2_000 });
}
