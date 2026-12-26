/**
 * When a strict endpoint refuses a parameter by its name, the line that keeps Omega from sending it: a `capabilities`
 * entry for the file the provider is defined in. Only settings the request builder reads are named, and only for a
 * parameter that was in the refused request.
 */
import { customProvidersPath } from "../chat/custom-providers.js";
import type {
  CustomProviderCapabilities,
  CustomProviderDef,
} from "../chat/custom-providers/types.js";
import {
  findOverlayModel,
  loadModelRegistry,
  toOverlayYaml,
} from "../connect/model-registry-overlay.js";

/** The lines to print for a refused request, none when its reply refuses no parameter that was sent. */
export function refusedParameterLines(input: {
  readonly definition: CustomProviderDef;
  readonly model: string;
  readonly reply: string;
  readonly sent: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}): readonly string[] {
  const refused = input.sent.find((name) => refusesParameter(input.reply, name));
  if (refused === undefined) return [];
  // The full-screen chat may leave the output limit to the model; line mode always sends one, and so does this protocol.
  const chat =
    refused.endsWith("_tokens") && input.definition.kind !== "anthropic"
      ? "A chat in line mode"
      : "A chat turn";
  const same = `${chat} sends ${refused} too, so it fails with ${input.definition.id}/${input.model} the same way`;
  if (refused === "tools")
    return [
      `${same}. \`omega chat --text-tool-calling\` describes the tools in the prompt instead.`,
    ];
  const setting = input.definition.kind === "anthropic" ? undefined : SETTINGS.get(refused);
  if (setting === undefined) return [`${same}.`];
  return [`${same}. ${setting.effect}. ${whereToSet(input, setting.capability)}`];
}

interface Setting {
  readonly capability: CustomProviderCapabilities;
  readonly effect: string;
}

const LEAVES_OUT_EFFORT: Setting = {
  capability: { reasoningField: "none" },
  effect: "Omega can leave it out; /effort then changes nothing for this provider",
};

/** By the refused field: the setting that keeps it out of the request, and what it does. */
const SETTINGS: ReadonlyMap<string, Setting> = new Map<string, Setting>([
  [
    "max_tokens",
    {
      capability: { tokenParameter: "max_completion_tokens" },
      effect: "Omega can send max_completion_tokens in its place",
    },
  ],
  [
    "max_completion_tokens",
    {
      capability: { tokenParameter: "max_tokens" },
      effect: "Omega can send max_tokens in its place",
    },
  ],
  ["reasoning", LEAVES_OUT_EFFORT],
  ["reasoning_effort", LEAVES_OUT_EFFORT],
]);

const UNSUPPORTED =
  /\b(?:unsupported|unrecognized|unknown|unexpected|extra)\b|\bnot (?:supported|permitted|allowed|recognized)\b|\bdoes not support\b/iu;
/** A refusal of the value (`max_tokens is too large`), not of the parameter. */
const ABOUT_THE_VALUE =
  /\b(?:values?|too (?:large|small|high|low|long)|at (?:most|least)|maximum|minimum|exceeds?|greater|less)\b/iu;

/**
 * Whether one sentence of `reply` names `parameter` and says it is not supported. A name that is also an ordinary word
 * (`tools`, `reasoning`) counts only in quotes or right after "parameter:"; `model` never does, since such a reply is
 * about the model asked for.
 */
function refusesParameter(reply: string, parameter: string): boolean {
  if (parameter === "model") return false;
  const named = new RegExp(
    parameter.includes("_")
      ? `(?<![\\w.-])${parameter}(?![\\w-])`
      : `["'\`]${parameter}(?:\\.\\w+)*\\\\?["'\`]|\\b(?:parameter|argument|field)s?(?: supplied)?: ?${parameter}(?![\\w-])`,
    "u",
  );
  return reply
    .split(/[.;!]\s|\\n|\n/u)
    .some(
      (sentence) =>
        named.test(sentence) && UNSUPPORTED.test(sentence) && !ABOUT_THE_VALUE.test(sentence),
    );
}

/** The file, the entry in it, and the whole `capabilities` line it is to have, with what it has now kept. */
function whereToSet(
  input: {
    readonly definition: CustomProviderDef;
    readonly model: string;
    readonly env: NodeJS.ProcessEnv;
  },
  capability: CustomProviderCapabilities,
): string {
  const { definition, model, env } = input;
  if (definition.source !== "models.json") {
    const line = JSON.stringify({ ...definition.capabilities, ...capability });
    return `In ${customProvidersPath(env)}, give the provider "${definition.id}" this line:\n  "capabilities": ${line}`;
  }
  const registry = loadModelRegistry({ env });
  const layer = registry.providers.find(({ id }) => id === definition.id)?.layer;
  const file = registry.files.find((candidate) => candidate.layer === layer)!;
  // What a model's own entry sets wins over its provider's, so that is where it has to change.
  const entry = findOverlayModel(model, definition.id, registry);
  const ownModel = file.doc?.models?.find(
    ({ id, provider }) => id === entry?.id && provider === entry.provider,
  )?.capabilities;
  const inModel = Object.keys(capability).some(
    (key) => ownModel !== undefined && Object.hasOwn(ownModel, key),
  );
  const capabilities = {
    ...(inModel ? ownModel : file.doc?.providers?.[definition.id]?.capabilities),
    ...capability,
  };
  const place = inModel ? `the model "${model}"` : `the provider "${definition.id}"`;
  const line =
    file.format === "yaml"
      ? toOverlayYaml({ capabilities }, 2).trimEnd()
      : `  "capabilities": ${JSON.stringify(capabilities)}`;
  return `In ${file.path}, give ${place} this line:\n${line}`;
}
