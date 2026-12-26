import { looksLikeSecretValue } from "../chat/credential-value.js";
import type { ConnectVendor } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { regExpTest } from "../own-fields.js";
import { WHOLE_KEY } from "../secret-key-starts.js";

/**
 * What a person pastes for an API key, without what often comes along: a `NAME=value` line from a `.env` file or a
 * shell, `Bearer`, quotes, and characters nobody sees (a byte order mark, a zero-width space).
 */
export function pastedApiKey(raw: string): string {
  let key = raw.replace(/[\u200B-\u200D\u2060\uFEFF]/gu, "").trim();
  const line = /^(?:export\s+|set\s+|\$env:)?[A-Z][A-Z0-9_]*(?:KEY|TOKEN)\s*=\s*(\S.*)$/iu.exec(
    key,
  );
  if (line !== null) key = line[1]!.trim();
  const quoted = /^(["'`])(.*)\1$/u.exec(key) ?? /^[\u201C\u2018](.*)[\u201D\u2019]$/u.exec(key);
  if (quoted !== null) key = quoted[quoted.length - 1]!.trim();
  return key.replace(/^Bearer\s+/iu, "");
}

/**
 * Why `key` can not be a whole API key, or `undefined`. A vendor's page shows a saved key shortened (`sk-\u2026abcd`,
 * `sk-***abcd`); pasted, it can not even be sent, which used to be told as "offline" while the key was saved.
 */
export function incompleteApiKeyReason(vendor: ConnectVendor, key: string): string | undefined {
  // A Vertex value is a file path or JSON, and a local server takes whatever its owner chose.
  if (vendor === "vertex" || VENDOR_PROFILES[vendor]?.keyless === true) return undefined;
  if (/[^\x20-\x7e]|\*{3}|\.{3}/u.test(key)) {
    return "This is not the whole key: a part of it is hidden or not plain text. Copy it with the copy button on the page where the key was created; if that page shows it shortened, create a new key.";
  }
  if (/\s/u.test(key)) return "There is a space inside this key. Copy the whole key again.";
  return undefined;
}

/** How to paste into a hidden prompt here: Ctrl+V does nothing in an older Windows console and in most Linux terminals. */
export function pasteHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "To paste, click the right mouse button in this window.";
  return platform === "darwin" ? "To paste, press Cmd+V." : "To paste, press Ctrl+Shift+V.";
}

/**
 * An API key typed where a vendor command reads none: `omega login openai sk-...` or `omega login openai --api-key sk-...`.
 * The first word that is no flag and no flag's value names the vendor; a second one that {@link isKeyShaped} is the key.
 * A word after a flag this command does not know is that flag's value. `vendor` is the one the command goes to: one that
 * signs in without a key takes a typed word only with `--api-key`.
 */
export function misplacedApiKey(
  vendor: string | undefined,
  args: readonly string[],
  valueFlags: readonly string[],
  vendorOf: (word: string) => unknown,
): string | undefined {
  if (vendor !== undefined && signsInWithoutKey(vendor) && !args.includes("--api-key"))
    return undefined;
  let vendorSeen = false;
  let afterUnknownFlag = false;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    const flagValue = afterUnknownFlag;
    afterUnknownFlag = false;
    if (valueFlags.includes(word)) {
      if (word === "--provider" || word === "--vendor") vendorSeen = true;
      index += 1;
    } else if (word.startsWith("-")) {
      const namesVendor = vendorOf(word.replace(/^-+/u, "")) !== undefined;
      vendorSeen ||= namesVendor;
      afterUnknownFlag = !namesVendor && word !== "--api-key";
    } else if (flagValue) {
      continue;
    } else if (!vendorSeen) {
      vendorSeen = true;
    } else if (isKeyShaped(word) && vendorOf(word) === undefined) {
      return word;
    }
  }
  return undefined;
}

/** The vendors whose login is no key unless `--api-key` is given: a browser, an editor, a cloud account or a local server. */
function signsInWithoutKey(vendor: string): boolean {
  return (
    ["azure", "github-copilot", "gitlab", "openai-chatgpt", "opencode", "vertex"].includes(
      vendor,
    ) || VENDOR_PROFILES[vendor as ConnectVendor]?.keyless === true
  );
}

/**
 * A word that looks like a key. A file, a model or the name of a cloud resource can be as long and as mixed
 * (`Llama-3.1-70B-Instruct`), so a word with a dash, a dot or a slash needs the first letters of a key; any other key is
 * asked for. Some vendors' keys have no such letters, so a long name in one piece (`my_OpenAI_key_file_2024_backup`)
 * passes too: see {@link keyUnlessStored}.
 */
function isKeyShaped(word: string): boolean {
  return (
    looksLikeSecretValue(word) &&
    (regExpTest(WHOLE_KEY, word) ||
      /^(?:\w+|(?:(?:sk|csk|xai|pplx|nvapi)-|AIza)[\w-]+|eyJ[\w.-]+)$/u.test(word))
  );
}

/** The first letters that vendors give their keys. After `gsk_`, `hf_` and `fw_` comes one run of letters and digits. */
const KNOWN_KEY_START =
  /^(?:(?:sk|csk|xai|pplx|nvapi)-|AIza|eyJ|tgp_v1_|github_pat_|gh[opsu]_|(?:gsk|hf|fw)_[A-Za-z0-9]+$)/u;

/**
 * The typed `word`, unless it could take the place of a working credential by mistake: when `isStored` says that one is
 * there, only a word with the first letters of a key is taken. A store that can not be read counts as holding one.
 */
export async function keyUnlessStored(
  word: string | undefined,
  isStored: () => Promise<boolean>,
): Promise<string | undefined> {
  if (word === undefined || regExpTest(KNOWN_KEY_START, word) || regExpTest(WHOLE_KEY, word))
    return word;
  return (await isStored().catch(() => true)) ? undefined : word;
}
