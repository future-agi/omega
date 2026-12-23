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
 *   /model <known-model-id>  → switch to the vendor that lists it (the active one, then a configured one, wins a tie);
 *                              `maker/model` stays on OpenRouter and the gateway. When only a
 *                              vendor that is not connected lists it, and another provider is, the picker, with a
 *                              note that names both: a bare name never opens another vendor's key field
 *   /model <shorthand>       → switch the active backend to the id the shorthand names, as line mode does
 *                              (`/model fable` on anthropic is claude-fable-5-2; connect/model-aliases.ts)
 *   anything else            → a switch when the chat is on Bedrock and it is a Bedrock id or ARN; else the picker, with a note that says why; a provider not in use → its reason and the step
 */
export type TypedModelTarget =
  | { readonly kind: "switch"; readonly vendor: string; readonly modelId?: string }
  | { readonly kind: "picker"; readonly note?: string } | { readonly kind: "not-in-use"; readonly note: string };

/** The catalog lookup, injectable so the resolver is tested without the models.dev snapshot. */
export type VendorModels = (option: TuiModelOption) => readonly string[];

const defaultVendorModels: VendorModels = (option) =>
  nameableModelsForVendor(option.vendor, option.defaultModel, option.authMode);

/**
 * `activeVendor` is the vendor the live route is bound to (`TuiStatus.vendor`). A one-token name that is neither
 * a vendor nor a listed id is read as that vendor's model shorthand; without it, such a name opens the picker.
 */
export function resolveTypedModelTarget(
  query: string | undefined,
  allOptions: readonly TuiModelOption[],
  vendorModels: VendorModels = defaultVendorModels,
  activeVendor?: string, notInUse: (vendor: string) => string | undefined = () => undefined, // why a models.json provider is not in use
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
  const vendor = options.find((option) => option.vendor.toLowerCase() === normalizedHead);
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
        const slashVendor = options.find(
          (option) =>
            option.vendor.toLowerCase() === prefixLower ||
            option.vendor.toLowerCase() === canonicalPrefix.toLowerCase()
        );
        const kept = activeProviderModel(head, slashVendor?.vendor, options.find((option) => option.vendor.toLowerCase() === activeVendor?.toLowerCase()), vendorModels); if (kept !== undefined) return kept; if (slashVendor !== undefined) {
          // `openrouter/free` is an id of its own: the vendor's name in front of it is part of the model.
          const whole = head[sepIndex] === "/" ? wholeModelId(slashVendor.vendor, modelId) : modelIdTypedForBackend(slashVendor.vendor, modelId);
          slashMatch = { kind: "switch", vendor: slashVendor.vendor, modelId: whole ?? modelId };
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
    const ranked = [...options].sort(
      (a, b) =>
        Number(b.vendor.toLowerCase() === activeLower) - Number(a.vendor.toLowerCase() === activeLower) ||
        Number(b.configured) - Number(a.configured)
    );
    // The first vendor that lists the id but cannot be used yet: it needs a key or a login first.
    let unconnected: { readonly option: TuiModelOption; readonly modelId: string } | undefined;
    for (const option of ranked) {
      const listed = [option.defaultModel, ...vendorModels(option)].find((id) => id.toLowerCase() === needle);
      if (listed === undefined) continue;
      if (option.configured || option.via === "local" || option.vendor.toLowerCase() === activeLower) {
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
  const listed = [active.defaultModel, ...vendorModels(active)];
  const exact = listed.find((id) => id.toLowerCase() === name.toLowerCase());
  if (exact !== undefined) return { kind: "switch", vendor, modelId: exact };
  const maker = /^[^/:]+\//u.exec(name.toLowerCase())?.[0];
  if (maker === undefined || !namesModelsByMaker(vendor) || !chatProviderCredentialRequired(named) || named === vendor) return undefined;
  const served = vendor === "gateway" || listed.some((id) => id.toLowerCase().startsWith(maker));
  return served ? { kind: "switch", vendor, modelId: name } : undefined;
}
