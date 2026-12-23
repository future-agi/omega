import type { ConnectVendor } from "./store.js";
import { VENDOR_PROFILES } from "./vendor-metadata.js";
/**
 * Model-NAME shorthand → canonical model id, per vendor (M7). This is distinct from the `--backend`/`login`
 * VENDOR aliases in `VENDOR_PROFILES.aliases` (which select a vendor): these map a friendly model nickname a
 * user types (e.g. `/model opus`) to the exact provider model id (`claude-opus-5-6`). Kept small and explicit:
 * only vendors with stable, known ids get shorthands, and a name the table does not list passes through verbatim,
 * so fast-moving catalogs are never guessed. One key is also a real model id: `gpt-5` names `gpt-5.5` here.
 *
 * Matching trims the input and ignores letter case. A name the table does not list is returned unchanged; a listed
 * one comes back as the table's id, even when it already is one in another case (`GPT-4O` becomes `gpt-4o`).
 *
 * `fable` names the newest Claude Fable, Claude Fable 5.2 (`claude-fable-5-2`), whose window Anthropic's pages give as
 * 1M tokens; Claude Fable 5, a legacy model, is reached by its id, `claude-fable-5`. The setup page's table of
 * shorthands (docs/public-docs/chat/setup-and-login.md, "Model shorthands") lists every entry.
 */
const MODEL_ALIASES: Partial<Record<ConnectVendor, Readonly<Record<string, string>>>> = {
  anthropic: {
    opus: "claude-opus-5-6",
    sonnet: "claude-sonnet-5-6",
    haiku: "claude-haiku-5-5",
    // The models overview (platform.claude.com/docs/en/models/overview, read 2026-12-23) lists `claude-sonnet-5-6` and
    // `claude-fable-5-2` as the current Claude Sonnet and Claude Fable.
    fable: "claude-fable-5-2",
  },
  openai: {
    gpt: VENDOR_PROFILES.openai.defaultModel, // with a key; `modelNameToSend` (backend.ts) knows the other ways in
    "gpt-5": "gpt-5.5",
    "gpt5": "gpt-5.5",
    "4o": "gpt-4o",
    "gpt-4o": "gpt-4o",
  },
  google: {
    gemini: "gemini-3.5-flash-lite",
    "gemini-pro": "gemini-2.5-pro",
    "gemini-flash": "gemini-3.5-flash-lite",
  },
  qwen: {
    qwen: "qwen4-max",
    "qwen-max": "qwen-max",
    "qwen-plus": "qwen-plus",
  },
  moonshot: {
    kimi: "kimi-k3.1-pro",
    "kimi-k2": "kimi-k3.1-pro",
  },
  zai: {
    glm: "glm-5.3-flashx",
    "glm-4.6": "glm-4.6",
    "glm-4.5": "glm-4.5",
    "glm-air": "glm-4.5-air",
  },
  perplexity: {
    sonar: "sonar",
    "sonar-pro": "sonar-pro",
    "sonar-reasoning": "sonar-reasoning-pro",
  },
};

/**
 * Canonicalize a user-typed model shorthand to the vendor's real model id. Returns the input unchanged when
 * there is no shorthand entry (so an id the table does not list, real or unknown, passes through). Pure + testable.
 */
export function canonicalizeModelAlias(vendor: ConnectVendor, model: string): string {
  const table = MODEL_ALIASES[vendor];
  if (table === undefined) {
    return model;
  }
  const name = model.trim().toLowerCase();
  return (Object.hasOwn(table, name) ? table[name] : undefined) ?? model; // own keys only: `constructor` is no short name
}

/** The known model-name shorthands for a vendor (for help/discovery surfaces). */
export function modelAliasNames(vendor: ConnectVendor): readonly string[] {
  return Object.keys(MODEL_ALIASES[vendor] ?? {});
}

/** True for the short name that means the default of the way in use, so its model is known only with the credential. */
export function namesTheDefault(vendor: string, model: string | undefined): boolean {
  return vendor === "openai" && /^\s*(?:openai[:/])?gpt\s*$/iu.test(model ?? "");
}

/** What `gpt` sent up to 1.9. An address of the person's own still gets it. */
export const GPT_BEFORE = "gpt-5.5";

/**
 * Every model a short name can mean: one, and for `gpt` that of each way in. For a rule or a check that reads the name before
 * the credential is known.
 */
export function shortNameModels(vendor: ConnectVendor, model: string): readonly string[] {
  return namesTheDefault(vendor, model)
    ? [VENDOR_PROFILES.openai.defaultModel, VENDOR_PROFILES["openai-chatgpt"].defaultModel, GPT_BEFORE]
    : [canonicalizeModelAlias(vendor, model)];
}
