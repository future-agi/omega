import { canonicalizeModelAlias, modelAliasNames, namesTheDefault } from "../../connect/model-aliases.js";
import { vendorForBackend } from "../../connect/vendor-metadata.js";
import { isConnectVendor } from "../../connect/store.js";
import { nameableModelsForVendor } from "./model-catalog.js";
import type { TuiModelOption } from "./types.js";
import { modelIdTypedForBackend, wholeModelId } from "../../providers/typed-model-id.js";

/**
 * What a TYPED `/model <query>` means.
 *
 * `/model <anything>` used to open the picker and nothing else: a known name was ignored, and the
 * picker's own "+ type a custom model id…" row prefilled `/model ` — whose submit opened the picker
 * again. The TUI had no path to a typed model id at all. This resolves the query the way a person
 * means it:
 *
 *   /model                   → the picker
 *   /model <vendor>          → switch to that vendor's default model
 *   /model <vendor> <id>     → switch to that vendor with this exact id (the custom-id path; ids are
 *                              passed through, so a model the catalog does not list yet still works)
 *   /model <known-model-id>  → switch to the vendor that lists it (the active one, then the one this chat used last, then a
 *                              configured one, wins a tie); `maker/model` stays on OpenRouter and the gateway. When only a
 *                              vendor that is not connected lists it, and another provider is, the picker, with a
 *                              note that names both: a bare name never opens another vendor's key field
 *   /model <shorthand>       → switch the active backend to the id the shorthand names, as line mode does
 *                              (`/model fable` on anthropic is claude-fable-5-2; connect/model-aliases.ts)
 *   anything else            → a switch when the chat is on Bedrock and it is a Bedrock id or ARN; else the picker, with a note that says why; a provider not in use → its reason and the step
 */
export type TypedModelTarget =
  | { readonly kind: "switch"; readonly vendor: string; readonly modelId?: string }
  | { readonly kind: "picker"; readonly note?: string } | { readonly kind: "not-in-use"; readonly note: string };

/**
 * Providers whose ids are known to be their own. Every other route (OpenRouter, LM Studio, Azure, a provider of your own, ...)
 * may serve `openai/<id>` or any bare id itself, listed here or not.
 */
export const OWN_MODELS_ONLY: ReadonlySet<string> = new Set([
  "anthropic",
  "openai",
  "openai-chatgpt",
  "google",
  "groq",
  "xai",
  "deepseek",
  "mistral",
  "moonshot",
  "zai",
  "cerebras",
  "perplexity",
]);

/**
 * Omega's list for GitHub Copilot names its default model only, but it serves these makers' models. The provider in use
 * keeps the ids of its own maker.
 */
const COPILOT_SERVES: readonly (readonly [ids: RegExp, makers: readonly string[]])[] = [
  [/^(?:gpt-(?!oss)|o\d)/u, ["openai", "openai-chatgpt"]],
  [/^claude-/u, ["anthropic", "claude-code"]],
  [/^gemini-/u, ["google"]],
  [/^grok-/u, ["xai"]],
];

/** True when a chat that uses GitHub Copilot, or was on it, asks Copilot for this id, listed there or not. */
export const copilotTakes = (vendor: string, id: string, activeVendor: string | undefined): boolean =>
  vendor === "github-copilot" &&
  COPILOT_SERVES.some(([ids, makers]) => ids.test(id.toLowerCase()) && !makers.includes(activeVendor?.toLowerCase() ?? ""));

/** The two ways to OpenAI's models, a key and a ChatGPT sign-in, are one maker. */
const OPENAI_WAYS: readonly (string | undefined)[] = ["openai", "openai-chatgpt"];
const sameMaker = (named: string, vendor: string | undefined): boolean =>
  named === vendor || (OPENAI_WAYS.includes(named) && OPENAI_WAYS.includes(vendor));

/** The catalog lookup, injectable so the resolver is tested without the models.dev snapshot. */
export type VendorModels = (option: TuiModelOption) => readonly string[];

const defaultVendorModels: VendorModels = (option) =>
  nameableModelsForVendor(option.vendor, option.defaultModel, option.authMode);

/**
 * `used` is where this chat was before, the last one at the end: an id alone goes back there before it goes to another
 * provider that serves it. `activeVendor` is the vendor the live route is bound to (`TuiStatus.vendor`). A one-token name
 * that is neither a vendor nor a listed id is read as that vendor's model shorthand; without it, such a name opens the picker.
 */
export function resolveTypedModelTarget(
  query: string | undefined,
  allOptions: readonly TuiModelOption[],
  vendorModels: VendorModels = defaultVendorModels,
  activeVendor?: string, notInUse: (vendor: string) => string | undefined = () => undefined, // why a models.json provider is not in use
  used: readonly { readonly vendor: string; readonly model: string }[] = [],
): TypedModelTarget { const options = allOptions.filter((option) => option.waiting !== true || notInUse(option.vendor) === undefined); // the list may be older than the answer
  const tokens = (query ?? "").trim().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return { kind: "picker" };
  }
  const head = tokens[0]!;
  if (head.toLowerCase() === "echo" && tokens.length === 1) return { kind: "switch", vendor: "echo" };
  const headLower = head.toLowerCase();
  const normalizedHead =
    headLower === "claude-sub" || headLower === "claude-subscription" ? "claude-code" : headLower;
  const vendor = options.find((option) => option.vendor.toLowerCase() === headLower) ?? options.find((option) => option.vendor.toLowerCase() === normalizedHead);
  if (vendor !== undefined) {
    return tokens.length > 1
      ? { kind: "switch", vendor: vendor.vendor, modelId: tokens[1]! }
      : { kind: "switch", vendor: vendor.vendor };
  }
  const known = tokens.length === 1 && (options.some((option) => [option.defaultModel, ...vendorModels(option)].some((id) => id.toLowerCase() === headLower)) || activeVendorShorthand(head, options, activeVendor) !== undefined);
  const waiting = known ? undefined : notInUse(head); // a folder's provider id does not stand in the way of a model name
  if (waiting !== undefined) return { kind: "not-in-use", note: `${waiting}.` };
  if (tokens.length === 1) {
    // BUG-015: Accept `<vendor>/<model>` and `<vendor>:<model>` syntax alongside `<vendor> <model>`,
    // matching CLI commands like `omega provider check anthropic/claude-sonnet-5-5`.
    const sepIndex = head.search(/[/:]/u);
    let slashMatch: TypedModelTarget | undefined;
    if (sepIndex > 0 && sepIndex < head.length - 1) {
      const prefix = head.slice(0, sepIndex).trim();
      const modelId = head.slice(sepIndex + 1).trim();
      if (modelId.length > 0) {
        const prefixLower = prefix.toLowerCase();
        const canonicalPrefix =
          prefixLower === "claude-sub" || prefixLower === "claude-subscription"
            ? "claude-code"
            : (vendorForBackend(prefix) ?? prefixLower);
        const slashVendor =
          options.find((option) => option.vendor.toLowerCase() === prefixLower) ??
          options.find((option) => option.vendor.toLowerCase() === canonicalPrefix.toLowerCase());
        // Back to where this chat asked for exactly this id: `openai/gpt-4o` on OpenRouter is not OpenAI's paid key. On the named
        // provider itself, and for a chat that was there, the name means that provider.
        const named = slashVendor?.vendor;
        const before = [...used].reverse().find(({ vendor, model }) =>
          named !== undefined && vendor !== activeVendor && !sameMaker(named, vendor) && !sameMaker(named, activeVendor) &&
          [headLower, `${vendor}/${headLower}`, `${vendor}:${headLower}`].includes(model.toLowerCase()));
        if (before !== undefined) return { kind: "switch", vendor: before.vendor, modelId: head };
        const kept = activeProviderModel(head, slashVendor?.vendor, options.find((option) => option.vendor.toLowerCase() === activeVendor?.toLowerCase()), vendorModels); if (kept !== undefined) return kept; if (slashVendor !== undefined) {
          // `openrouter/free` is an id of its own: the vendor's name in front of it is part of the model.
          const whole = head[sepIndex] === "/" ? wholeModelId(slashVendor.vendor, modelId) : modelIdTypedForBackend(slashVendor.vendor, modelId);
          slashMatch = { kind: "switch", vendor: slashVendor.vendor, modelId: whole ?? modelId }; if (isAddedProviderOption(slashVendor.vendor)) return hasModel(slashVendor, head, vendorModels) ? { kind: "switch", vendor: slashVendor.vendor, modelId: head } : slashMatch;
          if (slashVendor.configured) {
            return slashMatch;
          }
        }
      }
    }
    const needle = head.toLowerCase();
    // SC-004 — when the active backend is `gateway` (configured via OMEGA_MODEL_BASE_URL / `--backend gateway`),
    // a bare model id like `/model claude-opus-5-5` should switch directly on the active gateway instead of
    // routing to an unconfigured direct vendor or failing with "isn't a known model".
    const gatewayOption = activeVendor?.toLowerCase() === "gateway"
      ? options.find((option) => option.vendor.toLowerCase() === "gateway" && option.configured)
      : undefined;
    if (gatewayOption !== undefined && slashMatch === undefined) {
      return { kind: "switch", vendor: gatewayOption.vendor, modelId: head };
    }
    const activeLower = activeVendor?.toLowerCase(); if (activeLower === "bedrock" && slashMatch === undefined && isBedrockModelId(head)) return { kind: "switch", vendor: "bedrock", modelId: head }; // no list has Bedrock's ids
    const lastUsed = (option: TuiModelOption): number => used.map(({ vendor }) => vendor).lastIndexOf(option.vendor);
    const ranked = [...options].sort(
      (a, b) =>
        Number(b.vendor.toLowerCase() === activeLower) - Number(a.vendor.toLowerCase() === activeLower) ||
        lastUsed(b) - lastUsed(a) ||
        Number(b.configured) - Number(a.configured)
    );
    const listedFor = (option: TuiModelOption, more: readonly string[] = []): string | undefined =>
      [option.defaultModel, ...vendorModels(option), ...more].find((id) => id.toLowerCase() === needle);
    // An id nobody lists may be a model of the provider in use: Copilot gets it only from a provider with its own ids alone.
    const copilotMayTake = activeLower === undefined || activeLower === "github-copilot" || OWN_MODELS_ONLY.has(activeLower)
      || options.some((option) => listedFor(option) !== undefined);
    // The first vendor that lists the id but cannot be used yet: it needs a key or a login first.
    let unconnected: { readonly option: TuiModelOption; readonly modelId: string } | undefined;
    for (const option of ranked) {
      const asked = used.filter(({ vendor }) => vendor === option.vendor).map(({ model }) => model);
      if (copilotMayTake && (asked.length > 0 || option.vendor === activeLower) && copilotTakes(option.vendor, head, activeVendor)) asked.push(head);
      const listed = listedFor(option, asked);
      if (listed === undefined) continue;
      if (option.configured || option.via === "local" || option.vendor.toLowerCase() === activeLower || asked.length > 0) {
        return { kind: "switch", vendor: option.vendor, modelId: listed };
      }
      unconnected ??= { option, modelId: listed };
    }
    if (slashMatch !== undefined) {
      return slashMatch;
    }
    const waitingPrefix = sepIndex > 0 ? notInUse(head.slice(0, sepIndex)) : undefined; if (waitingPrefix !== undefined) return { kind: "not-in-use", note: `${waitingPrefix}.` }; const shorthand = activeVendorShorthand(head, options, activeVendor);
    if (shorthand !== undefined) {
      return shorthand;
    }
    if (unconnected !== undefined) {
      const { option, modelId } = unconnected;
      const connected = ranked.find((candidate) => candidate.configured && candidate.vendor !== "echo");
      if (connected === undefined) return { kind: "switch", vendor: option.vendor, modelId };
      return {
        kind: "picker",
        note: `${connected.label} does not list "${head}" — opening the picker. To use it there anyway, type /model ${connected.vendor} ${head}. ${option.label} lists it but is not connected: /model ${option.vendor} ${modelId}.`,
      };
    }
  }
  const vendors = options.map((option) => option.vendor).slice(0, 4).join(", ");
  return {
    kind: "picker",
    note: `"${tokens.join(" ")}" isn't a known model — opening the picker. For an id the list doesn't show, type /model <vendor> <id>${vendors.length > 0 ? ` (vendors: ${vendors}${options.length > 4 ? ", …" : ""})` : ""}.`,
  };
}

/**
 * A model shorthand of the ACTIVE vendor, read from the table line mode's `/model <name>` reads (the shorthand
 * goes through `canonicalizeModelAlias` there too), so `/model fable` switches the same way on both surfaces.
 * Another vendor's shorthand, or a name the table does not list, gives `undefined`.
 */
function activeVendorShorthand(
  name: string,
  options: readonly TuiModelOption[],
  activeVendor: string | undefined,
): TypedModelTarget | undefined {
  if (activeVendor === undefined) {
    return undefined;
  }
  const vendor = options.find((option) => option.vendor.toLowerCase() === activeVendor.toLowerCase())?.vendor ?? activeVendor;
  const aliasVendor = vendor === "claude-code" ? "anthropic" : vendor;
  if (!isConnectVendor(aliasVendor) || !modelAliasNames(aliasVendor).includes(name.trim().toLowerCase())) {
    return undefined;
  }
  return { kind: "switch", vendor, modelId: namesTheDefault(aliasVendor, name) ? "gpt" : canonicalizeModelAlias(aliasVendor, name) };
}
import { isBedrockModelId } from "../bedrock-backend.js"; // appended so no line above moves
import { chatProviderCredentialRequired } from "../provider-catalog.js";
import { isAddedProviderOption } from "../provider-catalog-data.js";

function hasModel(option: TuiModelOption, id: string, vendorModels: VendorModels): boolean {
  return [option.defaultModel, ...vendorModels(option)].includes(id);
}

/** Providers that serve the models of many makers and write them `maker/model`, so that form names no other provider there. */
export function namesModelsByMaker(vendor: string | undefined): boolean {
  return vendor === "openrouter" || vendor === "gateway";
}

/**
 * The switch that keeps a chat on `active` for a typed name with `/` or `:` in it: a name that provider lists, and on
 * a provider that {@link namesModelsByMaker} also a `maker/model` it can have although the list does not show it (the
 * gateway has no list here; OpenRouter lists that maker's other models). `named` is the provider the part in front
 * stands for. One the person added, or one on this machine, is not a maker: its name still switches there.
 */
function activeProviderModel(
  name: string,
  named: string | undefined,
  active: TuiModelOption | undefined,
  vendorModels: VendorModels,
): TypedModelTarget | undefined {
  if (active === undefined) return undefined;
  const { vendor } = active;
  // `<its id>/<model>` is always the added provider's own, also when the provider in use lists that name.
  if (named !== undefined && named !== vendor && isAddedProviderOption(named)) return undefined;
  const listed = [active.defaultModel, ...vendorModels(active)];
  const exact = listed.find((id) => id.toLowerCase() === name.toLowerCase());
  if (exact !== undefined) return { kind: "switch", vendor, modelId: exact };
  const maker = /^[^/:]+\//u.exec(name.toLowerCase())?.[0];
  if (maker === undefined || !namesModelsByMaker(vendor) || !chatProviderCredentialRequired(named) || named === vendor) return undefined;
  const served = vendor === "gateway" || listed.some((id) => id.toLowerCase().startsWith(maker));
  return served ? { kind: "switch", vendor, modelId: name } : undefined;
}
