import { codexOfferedModels, readCodexListedModels } from "../connect/codex-models.js";
import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import { catalogRatesForVendor } from "../connect/models-dev.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { catalogBackedRegistry } from "../providers/catalog-registry.js";
import { routeReadsPictures } from "../providers/resolve-selection.js";
import { refusedDefaultModels } from "./default-model-notice.js";
import { OPENAI_SMALL_MODEL } from "./openai-small-model.js";

/** `atAnyPrice`: the older one ends, and nothing of its size costs as little. */
type Line = readonly [models: RegExp, newest: string, atAnyPrice?: true];

/** The newest Sonnet. The short name `sonnet` stays on the one before it in this version. */
const SONNET = "claude-sonnet-5-6";

const OPENAI: readonly Line[] = [
  [/^gpt-(?:4o|[\d.]+)-(?:luna|mini|nano)$/u, OPENAI_SMALL_MODEL],
  [/^gpt-(?:4o|[\d.]+)(?:-sol)?$/u, VENDOR_PROFILES.openai.defaultModel],
];

/**
 * The newest model of each line and size, per maker. The ids are those of the defaults and of the short names, so a new default is
 * followed here as well. A model that no line matches stays as it is.
 */
const NEWEST: ReadonlyMap<string, readonly Line[]> = new Map([
  [
    "anthropic",
    [
      [/^claude-opus-[\d.-]+$/u, VENDOR_PROFILES.anthropic.defaultModel],
      [/^claude-sonnet-[\d.-]+$/u, SONNET],
      [/^claude-haiku-[\d.-]+$/u, canonicalizeModelAlias("anthropic", "haiku")],
    ],
  ],
  ["openai", OPENAI],
  ["openai-chatgpt", OPENAI],
  ["qwen", [[/^qwen3-vl-plus$/u, "qwen3.7-plus", true]]], // ends on 1 March 2027
]);

/**
 * Models that their own provider has ended, or ends on a day it has named, with the one that takes their place. Google and
 * DeepSeek answer with that one already, at its price (ai.google.dev/gemini-api/docs/deprecations and
 * api-docs.deepseek.com/guides/vision, read 2026-12-24).
 */
const ENDED: ReadonlyMap<string, string> = new Map([
  ["google:gemini-2.5-pro", "gemini-3.8-flash"],
  ["qwen:qwen-max", VENDOR_PROFILES.qwen.defaultModel], // 1 March 2027
  ["deepseek:deepseek-v4-flash", VENDOR_PROFILES.deepseek.defaultModel],
  ["deepseek:deepseek-v4-flash-vision-exp", VENDOR_PROFILES.deepseek.defaultModel],
]);

/** Whether `vendor` itself has ended `model` or has named its last day. */
export const hasEnded = (vendor: string, model: string): boolean => ENDED.has(`${vendor}:${model}`);

/** The version in a model's id: 5.6 of `claude-opus-5-6` and `claude-opus-5.6`, 4 of `gpt-4o`. A date is none. */
function version(id: string): number {
  const [, major = "0", minor = "0"] = /(\d{1,2})(?:[.-](\d{1,2}))?(?!\d)/u.exec(id) ?? [];
  return Number(major) + Number(minor) / 100;
}

/**
 * The newest model of the line and size of `model` that `vendor` offers, when that is another one: newer, and by the price list
 * not dearer. For a model that the provider has ended it is the one that took its place. OpenRouter puts the maker first and
 * writes `claude-opus-5.6` for `claude-opus-5-6`. A provider that is not in the table, such as one of the person's own, keeps
 * its model.
 */
export function newestOfLine(
  vendor: string,
  model: string,
  offered: readonly string[],
): string | undefined {
  const slash = vendor === "openrouter" ? model.indexOf("/") : -1;
  const prefix = model.slice(0, slash + 1);
  const lines = NEWEST.get(slash < 0 ? vendor : prefix.slice(0, -1));
  const line = lines?.find(([models]) => models.test(model.slice(prefix.length)));
  const replacement = ENDED.get(`${vendor}:${model}`);
  const target = replacement ?? line?.[1];
  if (target === undefined) return undefined;
  const dashed = (id: string): string => id.replaceAll(".", "-");
  const newest = offered.find((id) => dashed(id) === dashed(`${prefix}${target}`));
  if (newest === undefined) return undefined;
  if (replacement === undefined && version(newest) <= version(model)) return undefined;
  if (line?.[2] === true) return newest;
  const rates = catalogRatesForVendor(vendor === "openai-chatgpt" ? "openai" : vendor);
  const [now, before] = [rates[newest], rates[model]];
  return now !== undefined &&
    before !== undefined &&
    now.every((rate, at) => rate <= (before[at] ?? 0))
    ? newest
    : undefined;
}

/** Whether `model` costs more than each of `others` by the price list. A price that the list does not have counts as more. */
export function isDearer(vendor: string, model: string, others: readonly string[]): boolean {
  const rates = catalogRatesForVendor(vendor === "openai-chatgpt" ? "openai" : vendor);
  const known = others.flatMap((id) => (rates[id] === undefined ? [] : [rates[id]]));
  const own = rates[model];
  return (
    known.length > 0 &&
    (own === undefined || own.some((rate, at) => known.every((other) => rate > (other[at] ?? 0))))
  );
}

/** The one of `models` whose input and output cost least together, by the price list. */
export function cheapestOf(vendor: string, models: readonly string[]): string | undefined {
  const rates = catalogRatesForVendor(vendor === "openai-chatgpt" ? "openai" : vendor);
  const price = (id: string): number => (rates[id]?.[0] ?? Infinity) + (rates[id]?.[1] ?? Infinity);
  return models.filter((id) => price(id) < Infinity).sort((a, b) => price(a) - price(b))[0];
}

/** Tells which models a chat sends pictures to, by the model list that it asks before it does. A provider without one is left alone. */
export async function pictureReaders(
  env: NodeJS.ProcessEnv,
): Promise<(vendor: string, model: string) => boolean> {
  const { registry } = await catalogBackedRegistry({ env });
  return (vendor, model) => {
    const providerId = registry.providerId(vendor === "openai-chatgpt" ? "openai" : vendor);
    if (providerId === undefined) return true;
    const ref = { providerId, modelId: model };
    const found = registry.resolveRoute({ ref, allowUnlistedModel: true, allowDeprecated: true });
    return found.ok && routeReadsPictures(found.route);
  };
}

/** The model that 1.9.2 chose for a hard question on a ChatGPT sign-in. It has ended there. */
export const HARD_MODEL_OF_SIGN_IN_IN_192 = "gpt-5.5";

/**
 * The model that takes its place: the newest of its size. When Codex CLI has saved the account's own list and that model is not
 * on it, the biggest one on the list.
 */
export function hardModelOfSignIn(usable: (model: string) => boolean): string | undefined {
  const offered = codexOfferedModels();
  const listed = readCodexListedModels().filter((id) => offered.includes(id));
  const standard = VENDOR_PROFILES.openai.defaultModel;
  if (usable(standard) && (listed.length === 0 || listed.includes(standard))) return standard;
  const size = (id: string): number =>
    /-(?:luna|mini|nano)$/u.test(id) ? 0 : /-terra$/u.test(id) ? 1 : /-astra$/u.test(id) ? 3 : 2;
  return listed.filter(usable).sort((a, b) => size(b) - size(a) || version(b) - version(a))[0];
}

/** The models that a provider refused for this account, as `<vendor>:<model>`: `/model auto` does not choose one of them again. */
export interface AutoModelRefusals {
  readonly all: () => ReadonlySet<string>;
  /** For this chat only. What a later chat has to know is saved where the refusal is met (`resolveAutoModelBackend`). */
  readonly add: (vendor: string, model: string) => void;
}

export function createAutoModelRefusals(env: NodeJS.ProcessEnv): AutoModelRefusals {
  const here = new Set<string>();
  return {
    all: () => new Set([...here, ...refusedDefaultModels(env)]),
    add: (vendor, model) => here.add(`${vendor}:${model}`),
  };
}
