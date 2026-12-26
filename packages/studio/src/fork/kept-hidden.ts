// What an edit of a saved state leaves hidden stays as it is: one concern, pure. Studio sends "[redacted]" in place of a secret, so
// whoever changes one part of a value and sends the rest back as they saw it would store that word over the secret. A part that comes
// back as it was shown stands for the value there, where it is clear which one it is (hidden-parts.ts); any other is refused. Nothing
// is told by it: the secret stays where it was. Where nothing of the state is hidden, the word is a text like any other.

import { isDeepStrictEqual } from "node:util";
import type { JsonObject, JsonValue } from "@omega/core";
import { StudioProtocolError } from "@omega/studio-protocol";
import { redactStudioValue, type StudioRedactor, type StudioSecretSet } from "../http/redaction.js";
import { HIDDEN, hiddenParts, hiddenProblem, type HiddenPath } from "./hidden-parts.js";

type Secrets = StudioSecretSet | StudioRedactor | undefined;

/** Whether Studio shows any part of `held` hidden. */
export function hidesAny(held: JsonValue, secrets: Secrets): boolean {
  return !isDeepStrictEqual(redactStudioValue(held, secrets), held);
}

/** `held` under `name` as Studio shows it (the name decides how some values are hidden). */
function shownAs(name: string, held: JsonValue, secrets: Secrets): JsonValue {
  return Object.values(redactStudioValue({ [name]: held }, secrets))[0]!;
}

/** `sent` for `name` with each part that `held` shows only hidden put back; throws where it is not clear which one a part stands for. */
export function withKeptHidden(
  name: string,
  sent: JsonValue,
  held: JsonValue | undefined,
  secrets: Secrets,
): JsonValue {
  const { kept, lost } = hiddenParts(
    sent,
    held === undefined ? undefined : shownAs(name, held, secrets),
  );
  if (lost.length > 0) throw refusedHidden(hiddenProblem(name, lost[0]!), [name, ...lost[0]!.at]);
  return kept.reduce<JsonValue>((value, { at, from }) => put(value, at, partAt(held!, from)), sent);
}

/** The values of an edit, each as `withKeptHidden` has it beside what `held` has under its name. */
export function valuesWithKeptHidden(
  values: JsonObject,
  held: JsonObject | undefined,
  secrets: Secrets,
): JsonObject {
  return Object.fromEntries(
    Object.entries(values).flatMap(([name, value]) =>
      isKeptName(name, value, held, secrets)
        ? []
        : [[name, withKeptHidden(name, value, ownPart(held, name), secrets)]],
    ),
  );
}

/** Whether `name` is one that Studio hid and `value` what it held: it is left as it is. Any other name with the word is refused. */
export function isKeptName(
  name: string,
  value: JsonValue,
  held: JsonObject | undefined,
  secrets: Secrets,
): boolean {
  if (!name.includes(HIDDEN)) return false;
  const shown = held === undefined ? undefined : redactStudioValue(held, secrets);
  if (isDeepStrictEqual(ownPart(shown, name), value)) return true;
  throw refusedHidden(hiddenProblem("values", { at: [name], why: "name" }), [name]);
}

const refusedHidden = (words: string, at: HiddenPath) =>
  new StudioProtocolError("invalid_request", words, 422, { field: ["values", ...at].join(".") });

const ownPart = (value: JsonObject | undefined, key: string): JsonValue | undefined =>
  value !== undefined && Object.hasOwn(value, key) ? value[key] : undefined;

function partAt(value: JsonValue, at: HiddenPath): JsonValue {
  return at.reduce<JsonValue>((part, key) => (part as JsonObject)[key]!, value);
}

function put(value: JsonValue, at: HiddenPath, part: JsonValue): JsonValue {
  const [key, ...rest] = at;
  if (key === undefined) return part;
  if (Array.isArray(value))
    return value.map((item, index) => (index === key ? put(item, rest, part) : item));
  return Object.fromEntries(
    Object.entries(value as JsonObject).map(([name, item]) => [
      name,
      name === key ? put(item, rest, part) : item,
    ]),
  );
}
