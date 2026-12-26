/**
 * Which models a chat can use, in which order they stand, and which one is marked when the list of an account opens for the first time.
 * The lists that providers give carry no dates and seldom say what a model is for, so its name decides: the families that most people know
 * first, within a family the highest number first (`gpt-6.3` before `gpt-5.5`), families that nobody here knows at the end.
 */
import { VENDOR_PROFILES } from "../../connect/vendor-metadata.js";
import { regExpTest } from "../../own-fields.js";

/** What answers no chat by its name: pictures, films, sound, vectors, filters. */
const NO_CHAT =
  /embed|whisper|\btts\b|-tts|transcri|dall-?e|image|\bflux\b|stable-diffusion|sdxl|\bveo\b|veo-?\d|\bsora\b|sora-?\d|video|moderation|rerank|safeguard|llama-?guard|prompt-guard|speech|audio|realtime|\bocr\b|\blive\b|-live-|\bbge\b|\be5\b|lyria|robotics|orpheus|playai/iu;
/** The small one of a family stands behind the large one of the same number. */
const SMALL = /(?<!ge)mini|nano|lite|flash|haiku|small|tiny|fast|instant|air\b/iu;
const FAMILIES: readonly string[] = [
  "claude",
  "gpt",
  "o",
  "chatgpt",
  "codex",
  "gemini",
  "grok",
  "deepseek",
  "kimi",
  "qwen",
  "glm",
  "minimax",
  "llama",
  "mistral",
  "magistral",
  "devstral",
  "codestral",
  "ministral",
  "gemma",
  "command",
  "nova",
  "phi",
];

const nameOf = (id: string): string => id.slice(id.lastIndexOf("/") + 1).toLowerCase();

/** Whether a chat can use the model, as far as its name says. One that says nothing counts as one that can. */
export const canChat = (id: string): boolean => !regExpTest(NO_CHAT, id);

/** The number of a model's generation, 0 when its name has none. A date (`-20251001`, `-2512`) and a size (`70b`, `-72`) are none. */
export function generationOf(id: string): number {
  const name = nameOf(id);
  for (const found of name.matchAll(/\d+(?:[.-]\d{1,2}(?![\d.]*[bkm\d]))?/gu)) {
    const after = name.slice(found.index + found[0].length);
    const whole = Number(/^\d+/u.exec(found[0])![0]);
    if (whole >= 30 || /^(?:b|k|m|x\d)(?![a-z])/u.test(after)) continue;
    const part = /[.-](\d{1,2})$/u.exec(found[0]);
    return whole + (part === null ? 0 : Number(part[1]) / 100);
  }
  return 0;
}

/** The letters that a name begins with: `claude` for `claude-opus-5-6`, also behind `anthropic/` or `meta-`. */
export function familyOf(id: string): string {
  const name = nameOf(id).replace(/^(?:meta|moonshotai|zai|us\.anthropic|anthropic)[.-]/u, "");
  return /^[a-z]+/u.exec(name)?.[0] ?? "";
}

/** For `sort`: by family, in it the newest first, then the large before the small, then by name. */
export function compareNewest(one: string, other: string): number {
  const rank = (id: string): number => {
    const at = FAMILIES.indexOf(familyOf(id));
    return at < 0 ? FAMILIES.length : at;
  };
  const isUnknown = rank(one) === FAMILIES.length && rank(other) === FAMILIES.length;
  return (
    rank(one) - rank(other) ||
    (isUnknown ? familyOf(one).localeCompare(familyOf(other), "en") : 0) ||
    generationOf(other) - generationOf(one) ||
    Number(regExpTest(SMALL, one)) - Number(regExpTest(SMALL, other)) ||
    Number(one.includes("/")) - Number(other.includes("/")) || // the maker itself before who passes it on
    one.localeCompare(other, "en", { numeric: true })
  );
}

/** The same for the list of one account, where the company's own family stands first: `familyOf` its default model. */
export const compareAt =
  (own: string) =>
  (one: string, other: string): number =>
    Number(familyOf(one) !== own) - Number(familyOf(other) !== own) || compareNewest(one, other);

/** The models that Omega takes by itself for the best known companies, best first. */
const WELL_KNOWN: readonly string[] = [
  VENDOR_PROFILES.anthropic.defaultModel,
  VENDOR_PROFILES.openai.defaultModel,
  VENDOR_PROFILES.google.defaultModel,
];

/**
 * The model to begin with among `ids`: the one that Omega takes by itself where the account has it, the one of a well known company
 * otherwise, and the first of the list when none of these is there.
 */
export function bestModel(ids: readonly string[], preferred?: string): string | undefined {
  if (preferred !== undefined && ids.includes(preferred)) return preferred;
  const known = WELL_KNOWN.find((id) => ids.includes(id));
  if (known !== undefined) return newestFor(ids, known);
  const ordered = [...ids].sort(compareNewest);
  return ordered.find(canChat) ?? ordered[0];
}

/**
 * The model that a company's key begins with, from the list that the key itself gives: the newest of the company's own family, and
 * `standard`, the one Omega knows, where that is as new. Undefined when the list has none of that family.
 */
export function newestFor(ids: readonly string[], standard: string): string | undefined {
  const own = ids.filter((id) => canChat(id) && familyOf(id) === familyOf(standard));
  const newest = own.sort(compareNewest)[0];
  if (newest === undefined) return undefined;
  return own.includes(standard) && generationOf(standard) >= generationOf(newest)
    ? standard
    : newest;
}
