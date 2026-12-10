// The context values an assistant must carry: the names the agent's context schema marks required at its top level. As the server
// checks a context only when the assistant sets one, Save assistant refuses a draft whose context leaves one out, and while a chosen
// assistant's context lacks one, Send is disabled and says which to fill in. An assistant that sets no context (only a model, say) runs.

import type { StudioPresetConfig } from "@omega/studio-protocol/client";
import { isRecord, own as ownField } from "../util/shared-guards.js";
import { assistantConfig } from "./assistant-words.js";
import type { usePresets } from "./usePresets.js";

type Presets = Pick<ReturnType<typeof usePresets>, "catalog" | "chosen" | "version">;

const own = (value: unknown, key: string): unknown => (isRecord(value) ? ownField(value, key) : undefined);

/** The required context names the context leaves empty (absent, null or blank). */
export function missingKeys(schema: Record<string, unknown> | null | undefined, context: unknown): string[] {
  const required = schema === null || schema === undefined ? undefined : own(schema, "required");
  if (!Array.isArray(required)) return [];
  return required.filter((name): name is string => typeof name === "string").filter((name) => {
    const value = own(context, name);
    return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
  });
}

/** A context name as its field shows it: the schema's title, else the name. */
export function contextLabel(schema: Record<string, unknown> | null | undefined, name: string): string {
  const title = own(own(schema, "properties"), name);
  const text = own(title, "title");
  return typeof text === "string" && text.trim() !== "" ? text : name;
}

/** The required context values the context leaves empty, by their field labels. */
export function missingContext(schema: Record<string, unknown> | null | undefined, context: unknown): string[] {
  return missingKeys(schema, context).map((name) => contextLabel(schema, name));
}

/** The required context names the chosen assistant's shown version leaves empty in the context it sets (none when it sets no context,
 * and none for the agent's own assistant). */
export function chosenMissing(presets: Presets): string[] {
  const schema = presets.catalog?.options.contextSchema;
  if (presets.chosen === null || presets.chosen === undefined || schema === null || schema === undefined) return [];
  const config: StudioPresetConfig | undefined = assistantConfig(presets.chosen, presets.version);
  if (config === undefined || !Object.hasOwn(config, "context") || config.context === undefined) return [];
  return missingContext(schema, config.context);
}

/** Why Send is disabled for the chosen assistant, in words ("Fill in tier to run"), or undefined when it can run. */
export function runBlocked(presets: Presets): string | undefined {
  const missing = chosenMissing(presets);
  return missing.length === 0 ? undefined : `Fill in ${missing.join(", ")} to run`;
}
