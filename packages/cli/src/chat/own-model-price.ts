/**
 * The price a person wrote for a model in their OWN `models.json` (`omega models add ... --input-price ... --output-price ...`),
 * for a model whose provider has no list price in Omega. `/cost`, `--cost-budget-usd` and `--max-budget-usd` use it only then:
 * a vendor list price always wins (`turn-cost.ts`).
 *
 * Only the person's own file counts. A project's `.omega/models.json` comes with the folder, so a price in it says nothing
 * about what the person pays: it never prices a turn, and it never raises or lowers a spend cap. When a project's file gives
 * the provider another address, the person's price was not written for that address, and it is not used either.
 */
import {
  MODEL_REGISTRY_FILE_NAMES,
  loadModelRegistry,
  type MergedModelRegistry,
} from "../connect/model-registry-overlay.js";
import type { ModelProvider, OmegaModelPrice } from "@omega/core";
/** The person's own price, or why a price they may have written is not used. */
export type OwnModelPrice =
  | { readonly price: OmegaModelPrice; readonly problem?: undefined }
  | { readonly price?: undefined; readonly problem: string };
/** The own price of `model` at the provider `vendor`, why it is not used, or `undefined` when the own file names none. */
export function ownModelPrice(
  vendor: string,
  model: string,
  registry: MergedModelRegistry = loadModelRegistry(),
): OwnModelPrice | undefined {
  const own = registry.files.find((file) => file.layer === "global");
  if (own === undefined || !own.exists) return undefined;
  if (own.errors.length > 0 || own.doc === undefined) {
    return { problem: `your own ${MODEL_REGISTRY_FILE_NAMES[0]} has an error and is not used` };
  }
  const pricing = ownEntry(vendor, model, registry)?.pricing;
  if (pricing === undefined) return undefined;
  if (
    registry.providers.some(
      (provider) =>
        provider.id.toLowerCase() === vendor.toLowerCase() && provider.layer === "project",
    )
  ) {
    return {
      problem: `this project gives ${vendor} its own address, so the price in your own models.json is not used`,
    };
  }
  // A price of 0 would let a spend cap run for ever; the file's check refuses a negative one and one that is no number.
  if (!(pricing.input > 0 && pricing.output > 0)) {
    return { problem: "the price of 0 in your own models.json is not used" };
  }
  return { price: { inputPerMillionUsd: pricing.input, outputPerMillionUsd: pricing.output } };
}
/** What the own price of a call is looked up by. */
export interface OwnPriceTarget {
  readonly vendor: string;
  readonly model: string;
}
/**
 * The providers of a `models.json` that this process connected, by the model id each was connected for. Such a provider
 * declares no route, and its calls name the model alone.
 */
const connected = new Map<string, Set<string>>();
/** Notes that this process sends `model` to `vendor`, a provider the person or a project added. */
export function noteAddedProviderModel(vendor: string, model: string): void {
  const vendors = connected.get(model) ?? new Set<string>();
  connected.set(model, vendors.add(vendor));
}
/** The provider and model of a call: those of its declared route, else each added provider connected for the model `providerId` names. */
export function ownPriceTargets(
  providerId: string,
  route: ModelProvider["route"],
): readonly OwnPriceTarget[] {
  if (route !== undefined) return [{ vendor: route.providerId, model: route.modelId }];
  return [...(connected.get(providerId) ?? [])].map((vendor) => ({ vendor, model: providerId }));
}
/** The own price of a call. When two added providers have the model at different prices, a call does not say which it was. */
export function ownCallPrice(
  providerId: string,
  route: ModelProvider["route"],
): OwnModelPrice | undefined {
  const targets = ownPriceTargets(providerId, route);
  const [first, ...others] = targets.map(({ vendor, model }) => ownModelPrice(vendor, model));
  if (others.every((other) => JSON.stringify(other) === JSON.stringify(first))) return first;
  return {
    problem: `your providers ${targets.map(({ vendor }) => vendor).join(" and ")} do not have one price for it`,
  };
}

/** The command that writes the person's own price for a model: `edit` when their file has the model already. */
export function ownModelPriceCommand(
  vendor: string,
  model: string,
  registry: MergedModelRegistry = loadModelRegistry(),
): string {
  const verb = ownEntry(vendor, model, registry) === undefined ? "add" : "edit";
  return `omega models ${verb} ${model} --provider ${vendor} --input-price <USD per 1M tokens> --output-price <USD per 1M tokens>`;
}
function ownEntry(vendor: string, model: string, registry: MergedModelRegistry) {
  return registry.files
    .find((file) => file.layer === "global")
    ?.doc?.models?.find(
      (entry) => entry.provider.toLowerCase() === vendor.toLowerCase() && entry.id === model,
    );
}
