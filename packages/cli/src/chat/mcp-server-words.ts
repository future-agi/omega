/**
 * What a local MCP server wrote before it failed, to standard error or as plain text to its output, for the failure note
 * on the person's own terminal.
 * A server that stops at start says why there ("DATABASE_PATH is not set"), and without it the note only has an exit code.
 * One line is shown, without terminal codes. Masked in it: every environment value Omega gave the server, the
 * credentials in its start line ({@link credentialsGiven}) and every known secret.
 */
import { isSensitiveSecretFieldName, type McpClient, type McpLogEntry } from "@omega/core";
import {
  cutMasked,
  hasSecretShape,
  looksLikeGeneratedToken,
  maskEchoedValue,
  outputSpellingsOf,
  sanitizedTerminalText,
} from "../environment-variable-name.js";
import { regExpReplace, regExpTest } from "../own-fields.js";
import { looksLikeSecretValue } from "./credential-value.js";

const TAIL_CHARS = 8_192;
const SHOWN_CHARS = 200;
/** The exit can be seen before the last of standard error is read. */
const DRAIN_MS = 100;
const MASK = "[redacted]";

/** Names of a credential that core's rule leaves out, and names that only point at one or count something. */
const CREDENTIAL_NAME =
  /(?:key|auth|pwd|passwd|bearer|credentials?|creds?|jwt)$|(?:^|[-_.])(?:pat|pass)$/i;
const POINTER_NAME =
  /(?:file|path|dir|url|uri|endpoint|env|name|id|type|scopes?|tokenizer)$|^-*max/i;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const FILE_NAME =
  /\.(?:[cm]?[jt]sx?|py|json|toml|ya?ml|env|sh|exe|dll|cmd|bat|ps1|jar|whl|tgz|db|sqlite3?|txt|log|md)$/i;

const tails = new WeakMap<McpClient, () => string>();

function isCredentialName(name: string): boolean {
  return (
    !regExpTest(POINTER_NAME, name) &&
    (isSensitiveSecretFieldName(name) || regExpTest(CREDENTIAL_NAME, name))
  );
}

/** Whether one word reads as generated, unlike a file, a package or a version (`My-Server-2.1`). */
function isCredentialShaped(word: string): boolean {
  if (regExpTest(UUID, word) || hasSecretShape(word)) return true;
  const parts = word.split(/[._/+-]/);
  const unlikeNames = parts.filter((part) => !/^[A-Za-z]*\d{0,6}$/.test(part));
  if (regExpTest(FILE_NAME, word) || unlikeNames.join("").length < 6) return false;
  return [word, ...parts].some(
    (part) => looksLikeSecretValue(part) || looksLikeGeneratedToken(part),
  );
}

/**
 * The credentials in a start line or a setting: the value after a credential's name (`--api-key V`, `--token=V`,
 * `X-Api-Key: V`), the password of an address, and words that read as generated. A plain word with no such name is
 * not one, so files and packages stay readable.
 */
export function credentialsGiven(texts: readonly string[]): string[] {
  const found: string[] = [];
  const add = (value: string): void => {
    found.push(value, regExpReplace(value, /^(?:Bearer|Basic|Token)\s+/i, ""));
    try {
      found.push(decodeURIComponent(value));
    } catch {
      // not percent-encoded
    }
  };
  texts.forEach((text, index) => {
    const option = /^--?([\w.-]+)$/.exec(texts[index - 1] ?? "")?.[1];
    if (option !== undefined && isCredentialName(option) && !/^(?:--|-[A-Za-z]$)/.test(text)) {
      add(text);
    }
    const [, name = "", value = ""] = /^([\w.-]+)\s*[=:](.+)$/s.exec(text) ?? [];
    if (isCredentialName(name)) add(value.trim());
    for (const [, name = "", value = ""] of text.matchAll(
      /(?<![\w.-])([\w.-]+)\\?["']?\s*[=:]\s*\\?["']?(?=((?:(?:Bearer|Basic|Token)\s+)?[^\s"'`,;&}\\]+))/gi,
    )) {
      if (isCredentialName(name)) add(value);
    }
    for (const [, password = ""] of text.matchAll(/:\/\/[^\s/?#@:]*:([^\s/]+)@/g)) add(password);
    for (const piece of text.split(/[\s"'`,;&?#=:@<>(){}[\]|]+/)) {
      if (/^(?:~|\.{1,2})?[\\/](?!\/)/.test(piece)) continue; // a path on this machine
      if (!piece.startsWith("//") && isCredentialShaped(piece)) found.push(piece);
      found.push(...piece.split("/").filter(isCredentialShaped));
    }
    const words = text.split(/[\s"']+/).filter((word) => word !== "");
    if (words.length > 1) found.push(...credentialsGiven(words)); // sh -c "server --token V"
  });
  return found;
}

/** Every spelling to mask, longest first; also each line of a value that has several, such as a private key. */
function spellingsToMask(env: Readonly<Record<string, string>>, args: readonly string[]): string[] {
  const settings = Object.values(env);
  const values = [
    ...settings,
    ...settings.flatMap((setting) => credentialsGiven([setting])),
    ...credentialsGiven(args),
  ].flatMap((value) => [value, ...value.split(/\r?\n/)]);
  return [...new Set(values)]
    .filter((value) => value.length >= 4)
    .flatMap(outputSpellingsOf)
    .sort((a, b) => b.length - a.length);
}

/** Collects the end of what one server wrote; pass `stderr` and `onLog` to the client, then `attach` the client. */
export function mcpServerWords(
  env: Readonly<Record<string, string>> = {},
  args: readonly string[] = [],
): {
  readonly stderr: (chunk: string) => void;
  readonly onLog: (entry: McpLogEntry) => void;
  readonly attach: <T extends McpClient>(client: T) => T;
} {
  let tail = "";
  let cut = false;
  const add = (chunk: string): void => {
    tail += chunk;
    cut ||= tail.length > TAIL_CHARS;
    tail = tail.slice(-TAIL_CHARS);
  };
  return {
    stderr: add,
    onLog: ({ logger, data }) => {
      if (logger === "stdout" && typeof data === "string") add(`${data}\n`);
    },
    attach: (client) => {
      tails.set(client, () => {
        // The first line lost its start, and with it what makes a credential recognisable.
        const lines = !cut ? tail : tail.includes("\n") ? tail.slice(tail.indexOf("\n") + 1) : "";
        return spellingsToMask(env, args).reduce(
          (text, value) => text.replaceAll(value, MASK),
          lines,
        );
      });
      return client;
    },
  };
}

/** The line that most likely says why: the first that reads as an error, else the last one. */
export function reasonLine(text: string): string | undefined {
  const lines = sanitizedTerminalText(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line !== "" &&
        !/^(?:at |npm warn |npm (?:error|ERR!) (?:code|errno|syscall|path) |Node\.js v)/i.test(
          line,
        ),
    );
  return (
    lines.find((line) =>
      /error|cannot|can't|not found|not set|missing|required|invalid|denied|failed|refused/i.test(
        line,
      ),
    ) ?? lines.at(-1)
  );
}

/** `\n    server said: …` for a client whose server wrote to standard error, else an empty string. */
export async function mcpServerSaid(client: McpClient | undefined): Promise<string> {
  const read = client === undefined ? undefined : tails.get(client);
  if (read === undefined) return "";
  await new Promise((resolve) => setTimeout(resolve, DRAIN_MS));
  const line = reasonLine(read());
  return line === undefined
    ? ""
    : `\n    server said: ${cutMasked(maskEchoedValue(line), SHOWN_CHARS)}`;
}
