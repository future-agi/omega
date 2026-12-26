// The parts of a provider setting's value that are secret by themselves, so that they are masked where they stand alone: a password in an
// address, a header's value. The rest of such a value is an ordinary word: a version, a project's name, a host. Of any other variable
// that an agent gets the whole value is secret.
import { redactSecretsInText } from "@omega/core";
import { bridgeProxyUserinfoSecrets } from "@omega/studio-adapter-bridge";
import { isProviderAddress, isProviderSetting } from "./provider-settings.js";

/** None for a name that is no provider's setting. */
export function providerSettingSecrets(name: string, value: string): string[] {
  if (!isProviderSetting(name)) return [];
  if (name.endsWith("_HEADERS")) {
    const secrets = headerValues(value).flatMap((header) => {
      const token = /^\S+\s+(\S+)$/u.exec(header)?.[1];
      return token === undefined ? [header] : [header, token];
    });
    const long = secrets.filter((secret) => secret.length >= 4);
    return long.length > 0 ? long : [value];
  }
  const isAddress = value.includes("://") || isProviderAddress(name) || name.endsWith("_PROXY");
  const secrets = isAddress ? addressSecrets(value).filter((secret) => secret.length >= 4) : [];
  // A key that stands here by mistake, instead of an address or a project's name.
  return secrets.length === 0 && redactSecretsInText(value) !== value ? [value] : secrets;
}

/**
 * What of the variable `name` must not come back in an agent's answers. The agent can say every value it has. Only `true` and the
 * like and the settings we know are ordinary words; nobody can tell from another name or from a value that it is no secret.
 */
export function variableSecrets(name: string, value: string): string[] {
  if (/^(?:true|false|null|none)$/iu.test(value)) return [];
  return isProviderSetting(name) ? providerSettingSecrets(name, value) : [value];
}

/** What stands behind one of these in an address is the name of something: `deployments/gpt-4o-mini-2024-07-18`. */
const NAMED_BEHIND: ReadonlySet<string> = new Set([
  "deployments",
  "engines",
  "locations",
  "models",
  "projects",
  "regions",
]);

/** `text` without the signs `before` at its start and `after` at its end. Counted one by one: a long run of them inside costs nothing more. */
function withoutAround(text: string, before: RegExp, after: RegExp): string {
  let from = 0;
  let to = text.length;
  while (from < to && before.test(text.charAt(from))) from += 1;
  while (to > from && after.test(text.charAt(to - 1))) to -= 1;
  return text.slice(from, to);
}

/** Of an address its password and user, what its query says, but for the version, and what looks like a key in its path. A blank or a quote around it is no part of it. */
function addressSecrets(written: string): string[] {
  const value = withoutAround(written, /["'\s]/u, /["'\s]/u);
  const [, authority, path, query] = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#]*)([^?#]*)([^]*)$/iu.exec(
    value,
  )!;
  const userinfo = authority!.slice(0, Math.max(0, authority!.lastIndexOf("@")));
  const colon = userinfo.indexOf(":");
  const user = colon < 0 ? userinfo : userinfo.slice(0, colon);
  const password = colon < 0 ? "" : userinfo.slice(colon + 1);
  // A short word beside a password is a name. A key stands alone, or beside a filler: `<key>:x@`, `<key>:x-oauth-basic@`.
  const isName =
    /^[A-Za-z]?[a-z]{0,14}$/u.test(user) && password.length >= 4 && password !== "x-oauth-basic";
  const parts = path!.split("/");
  const inPath = parts
    .filter((_part, at) => at === 0 || !NAMED_BEHIND.has(parts[at - 1]!))
    .flatMap((part) => part.split(";"))
    .map((part) => part.slice(part.indexOf("=") + 1))
    .filter((part) => part.length >= 20 || (part.length >= 8 && /[A-Z0-9]/u.test(part)));
  const said = query!
    .split(/[?#&;]/u)
    .filter((part) => !part.startsWith("api-version="))
    .map((part) => part.slice(part.indexOf("=") + 1));
  return [
    ...bridgeProxyUserinfoSecrets(value),
    ...[...(isName ? [] : [user]), ...inPath, ...said].flatMap(asWritten),
  ];
}

/** A part of an address as it is written, and as it reads. */
function asWritten(part: string): string[] {
  try {
    return [...new Set([part, decodeURIComponent(part)])];
  } catch {
    return [part];
  }
}

/**
 * The values of `Name: value` lines, as OpenAI's and Anthropic's libraries read them, or of a JSON object of headers, as Google's does.
 * A line of another form is a secret as a whole, and so is what it says after `=`.
 */
function headerValues(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object") return valuesIn(parsed);
  } catch {
    /* Lines. */
  }
  return text
    .split(/\r?\n/u)
    .flatMap((line) =>
      /^[^:=]*:/u.test(line)
        ? [line.slice(line.indexOf(":") + 1)]
        : [line, ...line.split(",").map((pair) => pair.slice(pair.indexOf("=") + 1))],
    )
    .flatMap((value) => [value.trim(), withoutAround(value, /["'\s]/u, /["'\s,}]/u)])
    .filter((value, at, all) => value !== "" && all.indexOf(value) === at);
}

/** Every text and number in a JSON value, however deep. */
const valuesIn = (value: unknown): string[] =>
  value !== null && typeof value === "object"
    ? Object.values(value).flatMap(valuesIn)
    : value === null || typeof value === "boolean"
      ? []
      : [String(value)];
