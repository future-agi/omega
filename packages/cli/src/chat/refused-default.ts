import type { ModelProvider } from "@omega/core";
import { isLocalServerVendor } from "../connect/local-server-probe.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import { wordToCopy } from "../copy-line.js";
import { asksOwnServer } from "./config.js";
import { rememberInsteadOfDefault } from "./default-model-notice.js";
import { type AccessChoice, accountName, makerName } from "./ended-access.js";
import {
  isPriceUnknown,
  otherModels,
  type UnnamedDefault,
  unnamedDefaultOf,
} from "./other-models.js";
import { type AskedModel, refusedModelAdvice } from "./refused-model-advice.js";
import { rulesRefusedErrorIn } from "./rules-in-use.js";
import { signedOutErrorIn } from "./tui/signed-out.js";

/** A provider refused its default model, which nobody named: what a person is told, and the models they can go on with. */
export interface RefusedDefault {
  readonly vendor: string;
  readonly sentence: string;
  /** The same in a few words, for the status line. */
  readonly short: string;
  readonly choices: readonly AccessChoice[];
}

/** The way on for one chat after its default model was refused. */
export interface DefaultModelWayOut {
  /**
   * The question for this failure, when the provider refused the model and nobody had named it. A key or a project that the
   * provider refuses is not one: another model does not help there.
   */
  refused(
    error: unknown,
    provider: ModelProvider | undefined,
    asked: AskedModel,
  ): Promise<RefusedDefault | undefined>;
  /**
   * The provider answered: a model that was offered and taken is remembered, and the next chat starts on it. Returns the line
   * that says so.
   */
  answered(asked: AskedModel): string | undefined;
}

export function createDefaultModelWayOut(): DefaultModelWayOut {
  /** While the person tries the models they were offered. */
  let open:
    | {
        readonly unnamed: UnnamedDefault;
        readonly refused: readonly string[];
        readonly offered: readonly string[];
      }
    | undefined;
  /** The chat asks twice about one failure: before it looks for another provider, and when it ends the turn. */
  const found = new WeakMap<object, Promise<RefusedDefault | undefined>>();
  const isOffered = ({ model, provider }: AskedModel): boolean =>
    open !== undefined &&
    vendorForBackend(provider) === open.unnamed.vendor &&
    open.offered.includes(model);
  const offerOthers: DefaultModelWayOut["refused"] = async (error, provider, asked) => {
    const before = isOffered(asked) ? open : undefined;
    const unnamed = before?.unnamed ?? unnamedDefaultOf(provider);
    if (unnamed === undefined) return undefined;
    if (signedOutErrorIn(error) !== undefined || rulesRefusedErrorIn(error) !== undefined)
      return undefined;
    const reply = error instanceof Error ? error.message : String(error);
    if (refusedModelAdvice(reply, asked) === undefined) return undefined;
    open = undefined;
    const refused = [...(before?.refused ?? [unnamed.standard]), asked.model];
    const listed = await unnamed.listed().catch(() => undefined);
    if (listed === undefined && asksOwnServer(unnamed.vendor, asked.env)) return undefined; // nobody knows its models
    const offered = otherModels(unnamed, refused, asked.env, listed);
    if (offered.length === 0) return undefined;
    open = { unnamed, refused, offered };
    return {
      vendor: unnamed.vendor,
      sentence: refusedSentence(unnamed, asked),
      short: `${makerName(unnamed.vendor)} ${isLocalServerVendor(unnamed.vendor) ? "has no such model" : "refused the model"}`,
      choices: [
        ...offered.map((model) => ({
          kind: "go-on" as const,
          label: `Go on with ${model}${isPriceUnknown(unnamed.vendor, model) ? " (Omega does not know its price)" : ""}`,
          vendor: unnamed.vendor,
          model,
          insteadOfDefault: true as const,
        })),
        { kind: "not-now", label: "Not now" },
      ],
    };
  };
  return {
    refused(error, provider, asked) {
      const key = error instanceof Error ? error : undefined;
      const known = key === undefined ? undefined : found.get(key);
      const answer = known ?? offerOthers(error, provider, asked);
      if (key !== undefined) found.set(key, answer);
      return answer;
    },
    answered(asked) {
      const taken = isOffered(asked) ? open?.unnamed : undefined;
      open = undefined;
      if (taken === undefined) return undefined;
      const { vendor, standard } = taken;
      rememberInsteadOfDefault(vendor, standard, asked.model, asked.env);
      return `New chats with ${makerName(vendor)} start on ${asked.model} from now on. To choose another: /model`;
    },
  };
}

function refusedSentence({ vendor, signIn }: UnnamedDefault, { model, env }: AskedModel): string {
  if (vendor === "ollama")
    return `Ollama has no model "${model}" yet. \`ollama pull ${wordToCopy(model, "MODEL")}\` downloads it.`;
  if (isLocalServerVendor(vendor)) return `${makerName(vendor)} has no model "${model}".`;
  if (asksOwnServer(vendor, env)) return `Your model server has no model "${model}".`;
  return signIn
    ? `Your ${accountName(vendor)} sign-in can't use ${model}.`
    : `Your ${makerName(vendor)} key can't use ${model}.`;
}
