import path from "node:path";
import { modelListPrice } from "@omega/core";
import { connectHomeDir } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import type { ConnectVendor } from "../connect/store.js";
import {
  readJsonFileSafely,
  removeSavedOldDefault,
  writeChatConfigFileAtomically,
  type ChatConfig,
} from "./config.js";
import { oldDefaultModel } from "./old-default-models.js";

/**
 * True the first time `model` is announced as `vendor`'s default. `default-model-notices.json` in the Omega home
 * remembers it; a home that cannot be written never stops the command, and the line comes again next time.
 */
export function firstDefaultModelNotice(
  vendor: ConnectVendor,
  model: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const file = path.join(connectHomeDir(env), "default-model-notices.json");
  const read = readJsonFileSafely(file);
  const announced = read === undefined || Array.isArray(read) ? {} : read;
  if (Object.hasOwn(announced, vendor) && announced[vendor] === model) return false;
  try {
    writeChatConfigFileAtomically(file, { ...announced, [vendor]: model }, false);
  } catch {
    // Shown again next time.
  }
  return true;
}

/**
 * What to tell a person whose saved model is an earlier Omega default. `requested` is the model this start named (with a
 * flag or from the settings), `used` the one it runs on, `standard` the vendor's default now.
 * - Omega saved it and the provider ended it: the start already uses the default, so take it out of the settings.
 * - The person named it and the provider ended it: say so, change nothing.
 * - Omega saved it and it still works: keep it, and offer the new default once in an interactive chat, if it costs no more.
 */
export function savedOldDefaultNotice(input: {
  readonly config: ChatConfig | undefined;
  readonly vendor: ConnectVendor;
  readonly requested: string | undefined;
  readonly used: string;
  readonly standard: string;
  readonly interactive: boolean;
  readonly env: NodeJS.ProcessEnv;
}): string | undefined {
  const { config, vendor, requested, standard } = input;
  const { label } = VENDOR_PROFILES[vendor];
  const saved = config?.savedOldDefault?.backend === vendor ? config.savedOldDefault : undefined;
  if (requested === undefined) {
    if (saved?.ended !== true) return undefined;
    removeSavedOldDefault(saved);
    return `${saved.model} has ended at ${label}; using ${input.used}. To choose another: /model`;
  }
  if (requested !== config?.model) return undefined;
  if (oldDefaultModel(vendor, requested)?.ended === true)
    return `${requested} has ended at ${label}. To choose another: /model ${standard}`;
  if (
    !input.interactive ||
    saved?.model !== requested ||
    !costsNoMore(vendor, standard, requested) ||
    !firstDefaultModelNotice(vendor, standard, input.env)
  )
    return undefined;
  return `Your saved model ${requested} was Omega's default for ${label}; the default is now ${standard}. To switch: /model ${standard}`;
}

/** Whether both list prices are known and `model` is not dearer than `than`: an offer must not raise a bill unsaid. */
function costsNoMore(vendor: ConnectVendor, model: string, than: string): boolean {
  const now = modelListPrice(`${vendor}:${model}`);
  const before = modelListPrice(`${vendor}:${than}`);
  return (
    now !== undefined &&
    before !== undefined &&
    now.inputPerMillionUsd <= before.inputPerMillionUsd &&
    now.outputPerMillionUsd <= before.outputPerMillionUsd
  );
}
