import { type ModelProvider, modelListPrice } from "@omega/core";
import {
  installedModelMatch,
  isLocalServerVendor,
  isNonChatLocalModel,
} from "../connect/local-server-probe.js";
import {
  bundledCatalogForVendor,
  catalogModelIdsForVendor,
  catalogRatesForVendor,
} from "../connect/models-dev.js";
import type { ConnectVendor } from "../connect/store.js";
import { isAllowed } from "./start-default-model.js";

/** What a chat on which nobody named a model started with. */
export interface UnnamedDefault {
  readonly vendor: ConnectVendor;
  /** Omega's default at this provider. */
  readonly standard: string;
  /** The person signed in with an account, and does not send a key. */
  readonly signIn: boolean;
  /** The models the provider itself lists, when it can be asked. */
  readonly listed: () => Promise<readonly string[] | undefined>;
}

const defaults = new WeakMap<ModelProvider, UnnamedDefault>();

/** Records that nobody named the model of `provider`, and returns `provider`. */
export function withUnnamedDefault(
  provider: ModelProvider,
  unnamed: UnnamedDefault | undefined,
): ModelProvider {
  if (unnamed !== undefined) defaults.set(provider, unnamed);
  return provider;
}

/** What `provider` started with, when nobody named its model. */
export function unnamedDefaultOf(provider: ModelProvider | undefined): UnnamedDefault | undefined {
  return provider === undefined ? undefined : defaults.get(provider);
}

/** Models that do not hold a conversation, or are made for one field only. */
const NOT_FOR_A_CHAT =
  /embed|rerank|reward|moderation|guard|safety|whisper|transcri|\btts|-tts|speech|voice|audio|riva-|translate|parakeet|canary|image|flux|stable-diffusion|dall-e|sora|video|detect|\bveo|imagen|lyria|ocr|parse|retriev|\bpii|topic-control|calibration|realtime|-live|babbage|davinci|deep-research|computer-use|robotics|search|healthcare|legal|multi-agent|-(?:spot|us|eu|exp)$/iu;

const MOST_OFFERED = 3;

/** Where the nearest name is not the nearest model: these come first. */
const FIRST_CHOICES: Partial<Record<ConnectVendor, readonly string[]>> = {
  nvidia: ["nvidia/nemotron-3.5-super-vl-120b-a12b", "thinkingmachines/inkling-2-small"],
  xai: ["grok-4.20-0309-reasoning"],
};

/**
 * The models of the same provider that a chat can go on with when its default was refused, the nearest one first: chat
 * models of which none is known to be dearer than the default, by name the closest to it. `listed` is what the provider says
 * it has.
 */
export function otherModels(
  { vendor, standard }: Pick<UnnamedDefault, "vendor" | "standard">,
  refused: readonly string[],
  env: NodeJS.ProcessEnv,
  listed?: readonly string[],
): readonly string[] {
  if (isLocalServerVendor(vendor)) {
    const installed = (listed ?? []).filter((id) => !isNonChatLocalModel(id));
    return installed
      .filter((id) => !refused.some((model) => installedModelMatch([id], model) !== undefined))
      .filter((id) => isAllowed(vendor, id, env))
      .slice(0, MOST_OFFERED);
  }
  const known = catalogModelIdsForVendor(vendor);
  const pick = (ids: readonly string[]) => nearest(vendor, standard, refused, env, ids);
  if (listed === undefined) return pick(known);
  const both = pick(known.filter((id) => listed.includes(id)));
  return both.length > 0 ? both : pick(listed);
}

function nearest(
  vendor: ConnectVendor,
  standard: string,
  refused: readonly string[],
  env: NodeJS.ProcessEnv,
  ids: readonly string[],
): readonly string[] {
  const price = pricesAt(vendor);
  const most = price(standard);
  // Without prices the size in the name says something: a much larger model costs more.
  const larger = (id: string): number =>
    most === undefined ? Math.max(0, sizeIn(id) - sizeIn(standard)) : 0;
  const found: string[] = [];
  const first = [...(FIRST_CHOICES[vendor] ?? [])].reverse();
  const ranked = ids
    .filter(
      (id) =>
        !refused.includes(id) &&
        !NOT_FOR_A_CHAT.test(id) &&
        !isNonChatLocalModel(id) &&
        costsNoMore(price(id), most),
    )
    .map((id) => ({
      id,
      first: first.indexOf(id),
      larger: larger(id),
      near: sameStart(id, standard),
      cost: price(id)?.output ?? 0,
    }))
    .sort(
      (left, right) =>
        right.first - left.first ||
        left.larger - right.larger ||
        right.near - left.near ||
        right.cost - left.cost,
    );
  for (const { id } of ranked) {
    if (isAllowed(vendor, id, env)) found.push(id);
    if (found.length === MOST_OFFERED) break;
  }
  return found;
}

interface Price {
  readonly input: number;
  readonly output: number;
}

function pricesAt(vendor: ConnectVendor): (model: string) => Price | undefined {
  const rates = catalogRatesForVendor(vendor);
  return (model) => {
    const list = modelListPrice(`${vendor}:${model}`);
    if (list !== undefined)
      return { input: list.inputPerMillionUsd, output: list.outputPerMillionUsd };
    const [input, output] = Object.hasOwn(rates, model) ? (rates[model] ?? []) : [];
    return input === undefined || output === undefined ? undefined : { input, output };
  };
}

/** An offer must not raise a bill unsaid. Where the price of the default is not known, no price can be compared. */
const costsNoMore = (price: Price | undefined, most: Price | undefined): boolean =>
  most === undefined ||
  (price !== undefined && price.input <= most.input && price.output <= most.output);

/** Whether `model` is known to cost no more than `than` at this company. */
export const isNoDearer = (vendor: ConnectVendor, model: string, than: string): boolean => {
  const price = pricesAt(vendor);
  return price(than) !== undefined && costsNoMore(price(model), price(than));
};

/**
 * What a person with a new key is told once, when the newest model of it costs at least twice what Omega's usual one does:
 * `gpt-6.2-sol costs about a quarter`. Undefined where it does not, or where a price is not known.
 */
export function usualCostsLess(vendor: ConnectVendor, newest: string, usual: string, env: NodeJS.ProcessEnv): string | undefined {
  const [now, less] = [newest, usual].map(pricesAt(vendor));
  if (now === undefined || less === undefined || newest === usual || !isAllowed(vendor, usual, env)) return undefined;
  const times = Math.min(now.input / less.input, now.output / less.output);
  if (!(times >= 2)) return undefined;
  const share = SHARES.find(([most]) => times < most)?.[1] ?? "less than a tenth";
  return `Model: ${newest}, the newest. ${usual} costs ${share}; /model changes it.`;
}
const SHARES: readonly (readonly [below: number, words: string])[] = [
  [2.5, "about half"],
  [3.5, "about a third"],
  [4.5, "about a quarter"],
  [5.5, "about a fifth"],
  [8, "less than a fifth"],
  [12.5, "about a tenth"],
];

/** The billions of parameters that a name gives, as in `Qwen3-8B`. */
const sizeIn = (id: string): number =>
  Number(/(?<![a-z\d.])(\d+(?:\.\d+)?)b\b/iu.exec(id)?.[1] ?? 0);

/** Whether the price of `model`, which only the provider's own list has, is known to nobody here. */
export const isPriceUnknown = (vendor: ConnectVendor, model: string): boolean =>
  !isLocalServerVendor(vendor) &&
  pricesAt(vendor)(model) === undefined &&
  !bundledCatalogForVendor(vendor)?.models.includes(model);

/** How many characters the two names have in common from the start. */
function sameStart(left: string, right: string): number {
  const [a, b] = [left.toLowerCase(), right.toLowerCase()];
  let length = 0;
  while (length < a.length && a[length] === b[length]) length += 1;
  return length;
}

/** `model` as it is typed after `--model` or `/model`, so that it goes to `vendor` and to no other provider. */
export const typedAt = (vendor: string, model: string): string =>
  model.startsWith(`${vendor}/`) && catalogModelIdsForVendor(vendor).includes(model)
    ? model
    : `${vendor}/${model}`;
