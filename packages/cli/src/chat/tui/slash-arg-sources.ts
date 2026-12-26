import { isDeprecatedModel } from "../../connect/models-dev.js";
import { modelsForVendor } from "./model-catalog.js";
import { canChat, orderOverAccounts, type ModelOfAccount } from "./model-order.js";
import type { SlashArgChoice, SlashArgSources } from "./slash-args.js";
import type { TuiModelOption } from "./types.js";

/**
 * The `/model <id>` value list: what a typed `/model <value>` will actually switch to (model-query.ts
 * `resolveTypedModelTarget` is the parser these values are written for).
 *
 *  - the models that can chat of every CONFIGURED vendor, in the order of the list that `/model` alone opens (model-order.ts
 *    `orderOverAccounts`): the current one first, then the ones used before, then the newest of each account;
 *  - the active vendor's as bare ids (`/model <known-model-id>` switches within the vendor that lists it, a configured vendor
 *    first), every other vendor's as `vendor/id` (the `<vendor>/<model>` form), so an id two vendors share is never ambiguous;
 *  - each vendor's own name (`/model <vendor>` switches to its default model, or asks for its key).
 *
 * The catalog's "type a custom model id…" row is not a value and is left out; a custom id is simply typed.
 * The list is capped so a vendor with a very large catalog cannot make every keystroke slow.
 */
export const MODEL_ARG_CHOICE_LIMIT = 400;

export type ModelArgVendorModels = (option: TuiModelOption) => readonly string[];

const defaultVendorModels: ModelArgVendorModels = (option) =>
  modelsForVendor(option.vendor, option.defaultModel, option.authMode);

/** A model id is an id: no spaces and no ellipsis (the catalog's custom-entry row has both). */
function isModelId(id: string): boolean {
  return id.length > 0 && !/\s/.test(id) && !id.includes("…");
}

export function modelArgChoices(
  options: readonly TuiModelOption[],
  active: { readonly vendor?: string; readonly model?: string; readonly used?: readonly string[] } = {},
  vendorModels: ModelArgVendorModels = defaultVendorModels,
): readonly SlashArgChoice[] {
  const choices: SlashArgChoice[] = [];
  const seen = new Set<string>();
  const push = (value: string, summary: string): void => {
    const key = value.toLowerCase();
    if (seen.has(key) || choices.length >= MODEL_ARG_CHOICE_LIMIT) {
      return;
    }
    seen.add(key);
    choices.push({ value, summary });
  };
  const activeVendor = active.vendor?.toLowerCase();
  const activeOption = options.find((option) => option.vendor.toLowerCase() === activeVendor);
  const safeModels = (option: TuiModelOption): readonly string[] => {
    try {
      return vendorModels(option).filter(isModelId);
    } catch {
      return [];
    }
  };
  // The offline echo is no model that somebody chooses; its name stands with the others at the end.
  const accounts = options.filter((option) => option.vendor !== "echo" && (option === activeOption || option.configured));
  const current = active.model !== undefined && isModelId(active.model) ? active.model : undefined;
  const models = accounts.flatMap((option): readonly ModelOfAccount[] => {
    const ids = safeModels(option).filter(canChat);
    const own = option === activeOption && current !== undefined && !ids.includes(current) ? [current, ...ids] : ids;
    return own.map((id) => ({ vendor: option.vendor, id, isEnding: isDeprecatedModel(option.vendor, id) }));
  });
  const order = orderOverAccounts(models, {
    isInUse: ({ vendor, id }) => vendor === activeOption?.vendor && id === current,
    used: active.used ?? [],
    standards: new Map(accounts.map((option) => [option.vendor, option.defaultModel])),
  });
  const labels = new Map(options.map((option) => [option.vendor, option.label]));
  for (const { vendor, id } of [...models].sort(order)) {
    push(vendor === activeOption?.vendor ? id : `${vendor}/${id}`, labels.get(vendor) ?? vendor);
  }
  for (const option of options) {
    const state = option.configured ? `default ${option.defaultModel}` : option.waiting === true ? "waiting for your answer: /trust" : "needs sign-in or a key";
    push(option.vendor, `${option.label} · ${state}`);
  }
  return choices;
}

/**
 * The `/model` value source the composer takes as `argumentChoices`. The list is built the first time a
 * `/model ` line asks for it, not on every render, and the same source comes back while the options and the
 * active model are unchanged, so the composer's memo holds. No options yet ⇒ no list, and `/model ` shows
 * its argument card as before.
 */
let lastModelSource:
  | {
      readonly options: readonly TuiModelOption[];
      readonly vendor: string | undefined;
      readonly model: string | undefined;
      readonly used: readonly string[] | undefined;
      readonly source: SlashArgSources;
    }
  | undefined;

export function modelArgSource(
  options: readonly TuiModelOption[],
  active: { readonly vendor?: string | undefined; readonly model?: string | undefined; readonly used?: readonly string[] | undefined } = {},
): SlashArgSources {
  const last = lastModelSource;
  if (
    last !== undefined &&
    last.options === options &&
    last.vendor === active.vendor &&
    last.model === active.model &&
    last.used === active.used
  ) {
    return last.source;
  }
  let built: readonly SlashArgChoice[] | undefined;
  const source: SlashArgSources = (command) => {
    if (options.length === 0 || (command !== "/model" && command !== "/models")) {
      return undefined;
    }
    built ??= modelArgChoices(options, {
      ...(active.vendor !== undefined ? { vendor: active.vendor } : {}),
      ...(active.model !== undefined ? { model: active.model } : {}),
      ...(active.used !== undefined ? { used: active.used } : {}),
    });
    return built.length > 0 ? built : undefined;
  };
  lastModelSource = { options, vendor: active.vendor, model: active.model, used: active.used, source };
  return source;
}
