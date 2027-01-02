/**
 * What the person says about the model route in the environment, for a route Omega does not know or knows wrongly:
 *
 *   OMEGA_CONTEXT_WINDOW=<tokens>         the context window of the route
 *   OMEGA_MAX_OUTPUT_TOKENS=<tokens|off>  the most tokens one reply may have
 *   OMEGA_INPUT_MODALITIES=<text|text,image>  what the model reads
 *
 * They are declared on the provider itself, so everything that reads `limits` and `supports` follows them: context
 * fitting, compaction, the output reserve, the image check before a request, and the placeholder that stands in for an
 * image a tool returned.
 */
import type { ModelLimits, ModelProvider } from "@omega/core";
import { ownCopy, ownField } from "../own-fields.js";

type Env = Readonly<Record<string, string | undefined>>;

export interface RouteOverrides {
  readonly contextTokens?: number;
  readonly outputTokens?: number;
  /** `false`: the model reads text only. `true`: it reads images too. Absent: nobody said. */
  readonly images?: boolean;
}

export type RouteOverridesReading =
  | { readonly ok: true; readonly overrides: RouteOverrides; readonly notices: readonly string[] }
  | { readonly ok: false; readonly message: string };

/** The variable as `env` itself holds it: a name that only `Object.prototype` answers is not set. */
export function ownEnvValue(env: Env, name: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined;
}

const MODALITIES_REFUSAL =
  "OMEGA_INPUT_MODALITIES takes text (the model reads no images) or text,image, with no empty item between or beside the commas. Leave it out to use what Omega knows about the model.";

function wholeNumber(raw: string): number | undefined {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * Reads the overrides. A window that is no number is named in a notice and not used, as before. A modality list that
 * cannot be read is refused, an empty item included: carrying on could send images to a model that takes none. Only a
 * variable that is absent or the empty string (`OMEGA_INPUT_MODALITIES=`) says nothing.
 */
export function readRouteOverrides(env: Env): RouteOverridesReading {
  const notices: string[] = [];
  const windowText = ownEnvValue(env, "OMEGA_CONTEXT_WINDOW")?.trim() ?? "";
  const contextTokens = wholeNumber(windowText);
  if (windowText !== "" && contextTokens === undefined) {
    notices.push(
      "omega: OMEGA_CONTEXT_WINDOW is NOT in force: it takes a whole number of tokens of 1 or more. Write it like this: OMEGA_CONTEXT_WINDOW=128000.\n",
    );
  }
  // `off`, `none`, `0` and an unreadable value set no limit here; the chat launch has its own line for the last.
  const outputTokens = wholeNumber(ownEnvValue(env, "OMEGA_MAX_OUTPUT_TOKENS")?.trim() ?? "");

  const list = ownEnvValue(env, "OMEGA_INPUT_MODALITIES") ?? "";
  const listed = list === "" ? [] : list.split(",").map((word) => word.trim().toLowerCase());
  const known = listed.every((word) => word === "text" || word === "image");
  if (listed.length > 0 && (!known || !listed.includes("text"))) {
    return { ok: false, message: MODALITIES_REFUSAL };
  }
  return {
    ok: true,
    notices,
    overrides: {
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(listed.length > 0 ? { images: listed.includes("image") } : {}),
    },
  };
}

/**
 * The route's limits with the overrides in them. The window replaces the declared one, its input share included. The
 * output limit only lowers a declared one: a request above what the model can write is refused by the provider.
 */
export function limitsWithOverrides(
  declared: ModelLimits | undefined,
  overrides: RouteOverrides,
): ModelLimits | undefined {
  const { contextTokens, outputTokens } = ownCopy(overrides);
  if (contextTokens === undefined && outputTokens === undefined) return declared;
  const {
    inputTokens,
    contextTokens: declaredWindow,
    outputTokens: declaredOutput,
    ...rest
  } = ownCopy(declared);
  const lowersOutput =
    outputTokens !== undefined &&
    !(declaredOutput !== undefined && declaredOutput.value <= outputTokens);
  const output = lowersOutput ? { value: outputTokens, source: "user" as const } : declaredOutput;
  return {
    ...rest,
    ...(contextTokens !== undefined
      ? { contextTokens: { value: contextTokens, source: "user" as const } }
      : {
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(declaredWindow !== undefined ? { contextTokens: declaredWindow } : {}),
        }),
    ...(output !== undefined ? { outputTokens: output } : {}),
  };
}

/**
 * Declares the overrides on `provider` and returns the same object: its credential, billing and endpoint are looked up
 * by identity, so a copy would lose them. Throws when the provider cannot be changed.
 */
export function withRouteOverrides(
  provider: ModelProvider,
  overrides: RouteOverrides,
): ModelProvider {
  const declare = (name: "limits" | "supports", value: unknown): void => {
    if (
      !Reflect.defineProperty(provider, name, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    ) {
      throw new TypeError(`The provider ${provider.id} does not let its ${name} be set.`);
    }
  };
  const { contextTokens, outputTokens, images } = ownCopy(overrides);
  if (contextTokens !== undefined || outputTokens !== undefined) {
    declare("limits", limitsWithOverrides(ownField(provider, "limits"), overrides));
  }
  if (images === false) {
    declare("supports", ["text"]);
  } else if (images === true && !provider.supports.includes("image")) {
    declare("supports", [...provider.supports, "image"]);
  }
  return provider;
}
