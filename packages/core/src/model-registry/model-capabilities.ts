/**
 * What the operator says a model takes, for a model id Omega has no entry for.
 *
 * Behind a gateway any id can stand for any model, so Omega can only guess from the name whether a model reads images.
 * `<omega home>/model-capabilities.json`, or the file `OMEGA_MODEL_CAPABILITIES_FILE` names, settles it:
 *
 *   { "version": 1, "models": { "acme/open-coder-1": { "input_modalities": ["text", "image"] } } }
 *
 * The file decides in both directions: `["text"]` also takes the image tool away from an id whose name suggests vision.
 * A project folder cannot supply this file, because a cloned repository would then decide what is sent to a model.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { ownField } from "../own-fields.js";
import { omegaUserConfigPath } from "../mcp-config.js";

export const MODEL_CAPABILITIES_FILE_ENV = "OMEGA_MODEL_CAPABILITIES_FILE";
export const MODEL_CAPABILITIES_FILE_NAME = "model-capabilities.json";
const INPUT_MODALITIES = ["text", "image"] as const;
export type ModelInputModality = (typeof INPUT_MODALITIES)[number];

export interface DeclaredModelCapabilities {
  readonly inputModalities?: readonly ModelInputModality[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** What the text declares for `model`, or `undefined` when it has no entry. Throws, naming the field, when it is not valid. */
export function parseModelCapabilities(
  text: string,
  model: string,
): DeclaredModelCapabilities | undefined {
  const doc = JSON.parse(text) as unknown;
  if (!isObject(doc)) throw new Error("must be a JSON object");
  const version = ownField(doc, "version");
  if (version !== undefined && version !== 1) throw new Error("version: must be 1");
  const models = ownField(doc, "models");
  if (!isObject(models)) throw new Error("models: must be an object keyed by model id");
  if (!Object.hasOwn(models, model)) return undefined;
  const entry = models[model];
  const at = `models[${JSON.stringify(model)}]`;
  if (!isObject(entry)) throw new Error(`${at}: must be an object`);
  const modalities = ownField(entry, "input_modalities");
  if (modalities === undefined) return {};
  const known = INPUT_MODALITIES as readonly unknown[];
  if (
    !Array.isArray(modalities) ||
    !modalities.includes("text") ||
    !modalities.every((item) => known.includes(item))
  ) {
    throw new Error(
      `${at}.input_modalities: must be a list of "text" and "image" that holds "text"`,
    );
  }
  return { inputModalities: modalities as ModelInputModality[] };
}

/** Reads the operator's file. No file means nothing is declared; a file that cannot be used is an error that names it. */
export function declaredModelCapabilities(
  env: NodeJS.ProcessEnv,
  model: string,
): DeclaredModelCapabilities | undefined {
  const named = env[MODEL_CAPABILITIES_FILE_ENV]?.trim();
  const file = named
    ? path.resolve(named)
    : path.join(path.dirname(omegaUserConfigPath(env)), MODEL_CAPABILITIES_FILE_NAME);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!named && (code === "ENOENT" || code === "EACCES" || code === "EPERM")) return undefined;
    throw new Error(
      `The model capabilities file ${file} could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}).`,
    );
  }
  try {
    return parseModelCapabilities(text, model);
  } catch (error) {
    throw new Error(
      `The model capabilities file ${file} is not valid: ${(error as Error).message}.`,
    );
  }
}
