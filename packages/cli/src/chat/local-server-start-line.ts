/**
 * One line at the start of a chat whose model runs on this computer, when it cannot answer yet: the server does not run, it has no model, or
 * not this one. Without it the chat stood there as if all were well, and only the first message failed.
 */
import {
  installedModelMatch,
  isLocalServerVendor,
  type LocalServerVendor,
  probeLocalServer,
} from "../connect/local-server-probe.js";
import { suggestedOllamaModel } from "../connect/ollama-model-suggestion.js";
import { wordToCopy } from "../copy-line.js";

const NAMES: Readonly<Record<LocalServerVendor, string>> = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
};
/** How somebody starts it: most people have the app, a server has the command. */
const START: Readonly<Record<LocalServerVendor, string>> = {
  ollama: "Open the Ollama app or run `ollama serve`",
  lmstudio: "Start its server in LM Studio or run `lms server start`",
};

/** `Ollama is not running at http://localhost:11434. Open the Ollama app or run `ollama serve``, without the last words. */
export const localServerDown = (vendor: LocalServerVendor, address: string): string =>
  `${NAMES[vendor]} is not running at ${address}. ${START[vendor]}`;

export interface LocalServerStart {
  readonly vendor: string | undefined;
  readonly model: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch | undefined;
}

/** The line, or undefined when the server can answer, when it is slow or does not tell its models, and for every company. */
export async function localServerStartLine({
  vendor,
  model,
  env,
  fetch: fetchImpl,
}: LocalServerStart): Promise<string | undefined> {
  if (vendor === undefined || !isLocalServerVendor(vendor)) return undefined;
  const probe = await probeLocalServer(vendor, {
    env,
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
  });
  if (probe.nobodyThere)
    return `${localServerDown(vendor, probe.origin)}, then write your message.`;
  if (!probe.listed) return undefined;
  const isOllama = vendor === "ollama";
  if (probe.models.length === 0) {
    const first = suggestedOllamaModel(probe.origin);
    return isOllama
      ? `Ollama has no model yet. \`ollama pull ${wordToCopy(first.model, "MODEL")}\` loads one (${first.note}). Then choose it with /model.`
      : "LM Studio has no model yet. Download one there, then choose it with /model.";
  }
  if (installedModelMatch(probe.models, model) !== undefined) return undefined;
  const load = isOllama ? `, or run \`ollama pull ${wordToCopy(model, "MODEL")}\`` : "";
  return `${NAMES[vendor]} does not have ${model}. Choose one that it has with /model${load}.`;
}
