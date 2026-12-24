import type { ModelProvider } from "@omega/core";
import { resolveChatBackend } from "./backend-resolution.js";
import { bedrockModelNamed, builtInBedrockModel, isBedrockModelId } from "./bedrock-backend.js";
import type { ChatConfig } from "./config.js";
import { managedModelRefusal } from "./managed-settings.js";
import type { ChatCommandIo } from "./types.js";
/**
 * Another Bedrock model for a chat that runs on Bedrock: what a launch with `--backend bedrock --model <model>` gives,
 * when the managed settings allow it. `args` are the launch arguments, read for the retry count.
 */
export async function resolveBedrockModel(options: {
  readonly model: string;
  readonly io: Pick<ChatCommandIo, "env" | "fetch">;
  readonly config?: ChatConfig;
  readonly args?: readonly string[];
}): Promise<
  | { readonly ok: true; readonly provider: ModelProvider; readonly model: string }
  | { readonly ok: false; readonly reason: string }
> {
  const { env, fetch } = options.io;
  const quiet = { write: () => true }; // the launch said already which bedrock is in use
  const resolved = await resolveChatBackend(
    {
      ...(env !== undefined ? { env } : {}),
      ...(fetch !== undefined ? { fetch } : {}),
      stderr: quiet,
    },
    ["--backend", "bedrock", "--model", options.model, ...(options.args ?? [])],
    { ...(options.config !== undefined ? { config: options.config } : {}), chatTurns: true },
  );
  if (!resolved.ok) return { ok: false, reason: resolved.message };
  const { provider } = resolved;
  const model = resolved.model ?? builtInBedrockModel(provider) ?? provider.id;
  const reason = managedModelRefusal(env ?? process.env, model, "bedrock");
  return reason !== undefined ? { ok: false, reason } : { ok: true, provider, model };
}
/**
 * {@link resolveBedrockModel} for the word typed after `/model` in line mode. A word that is no Bedrock id is refused, as
 * the full screen opens its list for one: the switch is kept for the project, so a typing mistake would end the next chat
 * too. `bedrock:<name>` takes any name.
 */
export async function resolveTypedBedrockModel(
  options: Parameters<typeof resolveBedrockModel>[0],
): ReturnType<typeof resolveBedrockModel> {
  const { model } = options;
  if (isBedrockModelId(model) || bedrockModelNamed(model) !== undefined)
    return await resolveBedrockModel(options);
  const reason = `"${model}" is not a Bedrock model id or ARN. To send it all the same, type /model bedrock:${model}`;
  return { ok: false, reason };
}
