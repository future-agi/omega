/**
 * The parts of a credential that a server may repeat alone. An endpoint that refuses a request sometimes quotes not the
 * whole header it got but the secret in it: the credential after its scheme, the login a `Basic` value encodes, one
 * value of a cookie, or one side of an `id:secret` pair. Whoever hides a sent value hides these too.
 */
import { regExpTest } from "./own-fields.js";
import { secretValueSpellings } from "./provider-secret-mask.js";

/** The shortest part that is hidden: as short as the shortest known secret value. */
const SHORTEST_PART = 8;

const CREDENTIAL_HEADER = /auth|cookie|credential|key|password|secret|token/i;
/** One `id:secret` pair and nothing else; a URL is none. */
const ONE_PAIR = /^[^\s:]+:(?!\/\/)\S+$/;
/** Words, alone or joined as in `my-local-team`. */
const WORDS = /^(?:[A-Z]?[a-z]+|[A-Z]+)(?:[-_. ](?:[A-Z]?[a-z]+|[A-Z]+))*$/;
const ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/;
/** From this length on, words are a passphrase rather than a name. */
const PASSPHRASE = 20;

/**
 * What of `value`, sent in the header `header`, counts as a secret by itself. A part has 8 characters or more and does
 * not read as an ordinary word or name, so `team:production` does not hide the word "production" in an error text. In a header
 * whose name does not speak of a credential only the second side of a single `id:secret` pair counts. The whole value is
 * not in the list. {@link secretValueSpellings} gives the forms (JSON, URL) that a text can hold a part in.
 */
export function sentCredentialParts(header: string, value: string): readonly string[] {
  const text = value.trim();
  const named = regExpTest(CREDENTIAL_HEADER, header);
  if (!named && !regExpTest(ONE_PAIR, text)) return [];
  const scheme = /^[\w-]+(?=\s)/.exec(text)?.[0] ?? "";
  const credential = text.slice(scheme.length).trim();
  const login =
    scheme.toLowerCase() === "basic" ? Buffer.from(credential, "base64").toString("utf8") : "";
  const fields = credential
    .split(/[\s;,]+/)
    .map((field) => field.replace(/^[\w.-]+=(?=[^=])/, "").replace(/^"|"$/g, ""));
  const parts = new Set<string>();
  for (const unit of [credential, login, ...fields]) {
    if (named) parts.add(unit);
    if (unit.includes("://") || !unit.includes(":")) continue;
    parts.add(unit.slice(unit.indexOf(":") + 1));
    parts.add(unit.slice(unit.lastIndexOf(":") + 1));
    if (named) parts.add(unit.slice(0, unit.indexOf(":")));
  }
  return [...parts]
    .map((part) => part.trim())
    .filter((part) => part !== text && part.length >= SHORTEST_PART && !readsAsWords(part));
}

function readsAsWords(part: string): boolean {
  return regExpTest(ADDRESS, part) || (part.length < PASSPHRASE && regExpTest(WORDS, part));
}

/** Headers that say what a request is, and hold nothing of the person who sent it. */
const FRAMING = /^(?:accept|anthropic-(?:beta|version)|content-type|user-agent)$/i;

/** Every form in which a reply can repeat the key and the headers that were sent, or a part of them, longest first. */
export function sentCredentialSpellings(
  headers: Readonly<Record<string, string>>,
  key: string,
): readonly string[] {
  const values = [key, ...sentCredentialParts("authorization", key)];
  for (const [name, value] of Object.entries(headers)) {
    if (!regExpTest(FRAMING, name)) values.push(value, ...sentCredentialParts(name, value));
  }
  return secretValueSpellings(values);
}
