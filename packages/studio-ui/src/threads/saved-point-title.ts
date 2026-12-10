// A saved point's name in History: its step and the input its turn ran with. Apart from history-words so it loads with the
// History drawer, not the first page. Pure; reads own properties only.
import { secretValue } from "../fork/fork-name.js";
import { isInternalField } from "./history-value.js";
import { checkpointWords, shortValue, type Where } from "./history-words.js";

/**
 * A run's input in a few words, for a saved point's name: a string in quotes, else its first two top-level fields whose
 * values are words, numbers or yes/no, as "topic = refunds, depth = 2" (each value cut at 30 characters). Undefined when
 * none reads that way. A field named like a secret or holding a credential-shaped value is skipped. Reads own properties only.
 */
export function inputWords(input: unknown): string | undefined {
  if (typeof input === "string") return input.trim() === "" || secretValue("", input) ? undefined : shortValue(input.trim());
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const parts: string[] = [];
  for (const key of Object.keys(input)) {
    if (key.startsWith("_")) continue;
    const value: unknown = (input as Record<string, unknown>)[key];
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    // A credential, or a field named like a secret (api_key, token, password), is never part of a name.
    if (secretValue(key, value)) continue;
    const text = String(value).replace(/\s+/g, " ").trim();
    if (text === "") continue;
    parts.push(`${key} = ${text.length > 30 ? `${text.slice(0, 29)}…` : text}`);
    if (parts.length === 2) break;
  }
  return parts.length === 0 ? undefined : parts.join(", ");
}

/**
 * What a saved point holds, in a line: its step ("After Route", "Waiting") and the input its turn ran with, read from the
 * state's `input` ("After Research · topic = refunds, depth = 2"). Without one, the key its step changed against the run's
 * previous saved point (else the latest key) when its value reads as a word or number: "After Route · answer: "Yes"";
 * a list or record is not counted out ("3 items" says nothing), so the step stands alone. Keys starting with an underscore
 * are the engine's own and are left out. The time and turn are said apart, after it.
 */
export function savedPointTitle(input: { readonly where: Where; readonly state: unknown; readonly previous: unknown }): string {
  const words = checkpointWords(input.where);
  const step = words === "saved" ? "Saved" : words.charAt(0).toUpperCase() + words.slice(1);
  const object = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const state = object(input.state);
  if (state === undefined) return step;
  const given = Object.hasOwn(state, "input") ? inputWords(state.input) : undefined;
  if (given !== undefined) return `${step} · ${given}`;
  const keys = Object.keys(state).filter((key) => !key.startsWith("_") && !isInternalField(key));
  const before = object(input.previous);
  const changed = before === undefined ? undefined : keys.find((key) => JSON.stringify(state[key]) !== JSON.stringify(Object.hasOwn(before, key) ? before[key] : undefined));
  const key = changed ?? keys[keys.length - 1];
  const value = key === undefined ? undefined : state[key];
  return key === undefined || (value !== null && typeof value === "object") ? step : `${step} · ${key}: ${shortValue(value)}`;
}
