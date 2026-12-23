/**
 * What `omega setup` does with an answer at a terminal that did not work: it says what was wrong and asks again, where
 * it used to end with exit 1 or 2 after one mistake. Leaving after a mistake keeps that mistake's exit code, so nothing
 * that reads the code sees a success. Every text here is printed on the terminal only.
 */
import { closestProviderNames } from "../provider-name-refusal.js";
import { looksLikeSecretValue } from "../chat/credential-value.js";
import { regExpTest } from "../own-fields.js";
import { VENDOR_PROFILES, vendorForBackend } from "./vendor-metadata.js";
import type { ConnectVendor } from "./store.js";
import { API_KEY_VENDORS, LOCAL_SERVER_VENDORS } from "./vendor-argument.js";

/** The mistakes after which setup ends, so an answer that repeats by itself does not run for ever. A person never gets here. */
export const SETUP_ANSWER_LIMIT = 20;

const CLAUDE_CODE_ANSWER_RE = /^(?:claude[- ]code|claude-sub|claude-subscription)$/iu;

/** Whether the answer names the local Claude Code CLI. */
export function isClaudeCodeAnswer(answer: string): boolean {
  return regExpTest(CLAUDE_CODE_ANSWER_RE, answer);
}

/** The vendor an answer names, also as people write it: `OpenAI API key`, `Google Gemini`, `open router`, `ChatGPT`. */
export function setupAnswerVendor(answer: string): ConnectVendor | undefined {
  const words = answer
    .trim()
    .toLowerCase()
    .replace(/\s+(?:api\s*)?key$/u, "")
    .replace(/\s+api$/u, "");
  if (words === "chatgpt") return "openai"; // its key prompt also offers the ChatGPT sign-in
  return (
    vendorForBackend(words) ??
    vendorForBackend(words.replace(/\s+/gu, "-")) ??
    vendorForBackend(words.replace(/\s+/gu, "")) ??
    words
      .split(/\s+/u)
      .map((word) => vendorForBackend(word))
      .find((vendor) => vendor !== undefined)
  );
}

/** What to say after an answer that names no vendor. `shown` is the answer as it may be printed. */
export function unknownSetupAnswer(answer: string, shown: string): string {
  if (looksLikeSecretValue(answer)) {
    return "That looks like an API key. Type the name of its vendor first (for example openai); the key is asked for next.\n";
  }
  const known = [...API_KEY_VENDORS, ...LOCAL_SERVER_VENDORS].map((name) => ({
    name,
    aliases: VENDOR_PROFILES[name].aliases ?? [],
  }));
  const closest = closestProviderNames(answer, known);
  return (
    `Unknown vendor "${shown}". ${closest.length > 0 ? `Did you mean ${closest.join(" or ")}? ` : ""}` +
    'Choose a supported vendor (e.g. claude-code, anthropic, openai, xai, opencode, google, ollama) or type "skip".\n'
  );
}

/** Where the vendors people start with hand out keys. */
const KEY_PAGES: Partial<Record<ConnectVendor, string>> = {
  anthropic: "https://platform.claude.com/settings/keys",
  openai: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  openrouter: "https://openrouter.ai/settings/keys",
  groq: "https://console.groq.com/keys",
  mistral: "https://console.mistral.ai/api-keys",
};

/** Printed before the hidden key question: where the key comes from, and that nothing appears while it is pasted. */
export function setupKeyNote(vendor: ConnectVendor): string {
  const page = Object.hasOwn(KEY_PAGES, vendor) ? KEY_PAGES[vendor] : undefined;
  return `${page === undefined ? "" : `Get a key at ${page}\n`}Nothing appears while you type or paste the key; press Enter after it.\n`;
}

/** Printed right above the first question: the list before it is longer than many windows. */
export const SETUP_FIRST_QUESTION_NOTE =
  "Type one name and press Enter: openai, anthropic, google or openrouter if you have an API key, ollama for models on this computer.\n";

/** Said on standard error when the questions go into a file, where nobody can read them. */
export const SETUP_OUTPUT_REDIRECTED_NOTE =
  "omega setup asks questions, and its output goes into a file or another program, so you cannot see them here. Press Ctrl+C and run omega setup alone.\n";

/** The text of an answers file, also as Windows PowerShell writes one with `>` or Out-File: UTF-16 with a byte order mark. */
export function answersFileText(bytes: Uint8Array): string {
  return new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-8").decode(
    bytes,
  ); // drops the mark
}

/** What to add when JSON typed after `--answers` can not be read: Windows shells take its quotes away. */
export function inlineAnswersHint(raw: string): string {
  return regExpTest(/^'?\{/u, raw.trim())
    ? ". Some shells take the quotes out of JSON on the command line: save it in a file such as answers.json and use --answers answers.json"
    : "";
}

/** After Enter with nothing typed. The hidden field shows nothing, so a paste that did not arrive looks like one that did. */
export function noSetupKeyEntered(platform: NodeJS.Platform = process.platform): string {
  const paste =
    platform === "win32"
      ? "If you pasted one with Ctrl+V, this window did not pass it on: paste with a right-click."
      : "";
  return `No key entered; nothing stored.\n${paste === "" ? "" : `${paste}\n`}`;
}

/** After the vendor refused the key. `detail` is the vendor's own reason, already masked. */
export function setupKeyRefused(vendor: ConnectVendor, httpStatus: number, detail: string): string {
  return `✗ Rejected ${vendor} API key (HTTP ${httpStatus}${detail}); nothing stored. Check that you copied the whole key.\n`;
}
