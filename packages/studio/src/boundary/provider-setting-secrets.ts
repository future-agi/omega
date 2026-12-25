// The parts of a provider setting's value that are secret by themselves, so that they are masked where they stand alone: a password in an
// address, a header's value. The rest of such a value is an ordinary word: a version, a project's name, a host.
import { bridgeProxyUserinfoSecrets } from "@omega/studio-adapter-bridge";
import { isProviderSetting } from "./provider-settings.js";

/** None for a name that is no provider's setting. */
export function providerSettingSecrets(name: string, value: string): string[] {
  if (!isProviderSetting(name)) return [];
  const secrets = name.endsWith("_HEADERS")
    ? headerValues(value).flatMap((header) => {
        const token = /^\S+\s+(\S+)$/u.exec(header)?.[1];
        return token === undefined ? [header] : [header, token];
      })
    : bridgeProxyUserinfoSecrets(value);
  return secrets.filter((secret) => secret.length >= 4);
}

/** The values of `Name: value` lines, as OpenAI's and Anthropic's libraries read them, or of a JSON object of headers, as Google's does. */
function headerValues(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object")
      return Object.values(parsed).filter((value): value is string => typeof value === "string");
  } catch {
    /* Lines. */
  }
  return text
    .split(/\r?\n/u)
    .flatMap((line) => (line.includes(":") ? [line.slice(line.indexOf(":") + 1).trim()] : []))
    .filter((value) => value !== "");
}
