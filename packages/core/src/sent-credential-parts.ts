/**
 * The parts of a credential that a server may repeat alone. An endpoint that refuses a request sometimes quotes not the
 * whole header it got but the secret in it: the credential after its scheme, the login a `Basic` value encodes, one
 * value of a cookie, or one side of an `id:secret` pair. Whoever hides a sent value hides these too.
 */
import { regExpReplace, regExpTest } from "./own-fields.js";
import { secretValueSpellings } from "./provider-secret-mask.js";

/** The shortest part that is hidden: as short as the shortest known secret value. */
const SHORTEST_PART = 8;

const CREDENTIAL_HEADER = /auth|cookie|credential|key|password|secret|token/i;
/** One `id:secret` or `id|secret` pair and nothing else; a URL is none. */
const ONE_PAIR = /^[^\s:|]+(?:\||:(?!\/\/))\S+$/;
/** Words, alone or joined as in `my-local-team`. */
const WORDS = /^(?:[A-Z]?[a-z]+|[A-Z]+)(?:[-_. ](?:[A-Z]?[a-z]+|[A-Z]+))*$/;
const ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/;
/** From this length on, words are a passphrase rather than a name. */
const PASSPHRASE = 20;

const NAME_SEGMENT = /^(?:[A-Za-z]{1,19}|\d{1,8}|[A-Za-z\d]{1,5})$/;
const ROUTE_HEADER = /model|route|region|zone|engine|provider|deployment/i;
/** Words in a header name that speak of a person or a login, also beside a word of {@link ROUTE_HEADER}. */
const PERSON_HEADER = /account|bearer|jwt|login|pass|pin|pwd|session|sig|user/i;
const ROUTE_VENDOR =
  /^(?:anthropic|aws|azure|bedrock|cerebras|cohere|deepseek|fireworks|gcp|gemini|google|groq|huggingface|meta|mistral|moonshot|nvidia|ollama|openai|openrouter|perplexity|qwen|together|vertex|xai)$/i;

/** What a header sends that has to be hidden: its value and {@link sentCredentialParts}. Nothing when it names a route. */
export function sentCredentialValues(header: string, value: string): readonly string[] {
  return namesRoute(header, value.trim()) ? [] : [value, ...sentCredentialParts(header, value)];
}

/** `openai:gpt-4.1-mini` or `aws:us-east-1`: an error text that names the model or the region has to stay readable. */
function namesRoute(header: string, text: string): boolean {
  if (!regExpTest(ROUTE_HEADER, header) || !regExpTest(ONE_PAIR, text)) return false;
  if (regExpTest(CREDENTIAL_HEADER, header) || regExpTest(PERSON_HEADER, header)) return false;
  const [vendor, target] = sidesOf(text, /[:|]/);
  return regExpTest(ROUTE_VENDOR, vendor) && readsAsName(target);
}

/** Joined words, numbers and short codes, as in `gpt-4.1-mini`, `us-east-1` and `meta-llama/Llama-3.1-70B-Instruct`. */
function readsAsName(text: string): boolean {
  return text.split(/[-_./@:]/).every((segment) => regExpTest(NAME_SEGMENT, segment));
}

/**
 * What of `value`, sent in the header `header`, counts as a secret by itself. A part has 8 characters or more and does
 * not read as an ordinary word or name, so `team:production` does not hide the word "production" in an error text. In a
 * header whose name does not speak of a credential only the second side of a single `id:secret` pair counts, and none of
 * a route (`openai:gpt-4.1-mini`). The whole value is not in the list. {@link secretValueSpellings} gives the forms
 * (JSON, URL) that a text can hold a part in.
 */
export function sentCredentialParts(header: string, value: string): readonly string[] {
  const text = value.trim();
  if (namesRoute(header, text)) return [];
  const named = regExpTest(CREDENTIAL_HEADER, header);
  const scheme = /^[\w-]+(?=\s)/.exec(text)?.[0] ?? "";
  const credential = text.slice(scheme.length).trim();
  const login =
    scheme.toLowerCase() === "basic"
      ? Buffer.from(credential, "base64").toString("utf8")
      : encodedLogin(credential);
  if (!named && login === "" && !regExpTest(ONE_PAIR, text)) return [];
  const fields = credential
    .split(/[\s;,]+/)
    .map((field) => regExpReplace(regExpReplace(field, /^[\w.-]+=(?=[^=])/, ""), /^"|"$/g, ""));
  const parts = new Set<string>();
  for (const unit of [credential, login, ...fields]) {
    if (named || unit === login) parts.add(unit);
    if (unit.includes("://")) continue;
    if (regExpTest(/[:|]/, unit)) {
      const [id, secret] = sidesOf(unit, /[:|]/);
      parts.add(secret).add(unit.slice(Math.max(unit.lastIndexOf(":"), unit.lastIndexOf("|")) + 1));
      if (named) parts.add(id);
    }
    if (named && looksLikeDottedKey(unit)) {
      parts.add(unit.slice(unit.indexOf(".") + 1)).add(unit.slice(unit.lastIndexOf(".") + 1));
    }
  }
  return [...parts]
    .map((part) => part.trim())
    .filter((part) => part !== text && part.length >= SHORTEST_PART && !readsAsWords(part));
}

function sidesOf(text: string, separator: RegExp): readonly [string, string] {
  const at = text.search(separator);
  return [text.slice(0, at), text.slice(at + 1)];
}

/**
 * Whether what follows the last dot is a generated text, as in the `id.secret` keys of some vendors: 12 letters and
 * digits or more, of both kinds, and more than joined words, numbers and short codes. The end of a file name, a version
 * or a host name is not.
 */
function looksLikeDottedKey(unit: string): boolean {
  const end = unit.slice(unit.lastIndexOf(".") + 1);
  return (
    end !== unit &&
    end.length >= 12 &&
    regExpTest(/\d/, end) &&
    regExpTest(/[A-Za-z]/, end) &&
    !readsAsName(end)
  );
}

/** The `name:password` that `text` encodes in base64 without the word `Basic`; empty when it encodes none. */
function encodedLogin(text: string): string {
  if (text.length < 12 || !regExpTest(/^[A-Za-z\d+/_-]+={0,2}$/, text)) return "";
  const login = Buffer.from(text, "base64").toString("utf8");
  return regExpTest(/^[^\s:\p{C}\uFFFD]+:[^\p{C}\uFFFD]+$/u, login) ? login : "";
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
    if (!regExpTest(FRAMING, name)) values.push(...sentCredentialValues(name, value));
  }
  return secretValueSpellings(values);
}
