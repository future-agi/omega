/**
 * A word for one very call of a tool: the same tool with the same arguments has the same word, any other call another one.
 * The chat remembers by it which work was cut off or failed. It is made with a salt of this process, so nobody can find out
 * a short secret in the arguments by trying.
 */
import { createHmac, randomBytes } from "node:crypto";
import { stepKind } from "./step-words.js";

const SALT = randomBytes(32);
/** A command with more time, or with other words about it, is still the same command. Its folder and its input are not here. */
const BESIDE_A_COMMAND: ReadonlySet<string> = new Set([
  "timeoutMs",
  "timeout_ms",
  "timeout",
  "wallClockMs",
  "description",
]);

export function callWord(name: string, args: unknown): string {
  const given = parsed(args);
  const told =
    stepKind({ name }) === "run" && typeof given === "object" && given !== null
      ? Object.fromEntries(Object.entries(given).filter(([field]) => !BESIDE_A_COMMAND.has(field)))
      : given;
  return createHmac("sha256", SALT)
    .update(JSON.stringify([name, inOneOrder(told)]))
    .digest("base64url");
}

/** Some providers send the arguments as their JSON text. */
function parsed(args: unknown): unknown {
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args) as unknown;
  } catch {
    return args;
  }
}

/** An object as its sorted fields: the order in which the model names them says nothing. Its first sign tells it from a list. */
function inOneOrder(value: unknown): unknown {
  if (Array.isArray(value)) return ["[", ...value.map(inOneOrder)];
  if (typeof value !== "object" || value === null) return value;
  const fields = Object.entries(value).filter(([, it]) => it !== undefined);
  fields.sort(([a], [b]) => (a < b ? -1 : 1));
  return ["{", ...fields.map(([name, it]) => [name, inOneOrder(it)])];
}
