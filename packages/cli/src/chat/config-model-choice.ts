/**
 * The backend and model a chat config file names: which text is accepted.
 *
 * Both names are shown in many places: the header, the status line, the resume command. A name that holds a control
 * character is not a name: it is left out when the file is read, so no surface has to clean it, and the load reports
 * which key was ignored without repeating its value.
 */
import { plainNameText } from "./terminal-text-sanitizer.js";
import type { ChatConfig, ChatConfigDiagnostic, ChatConfigDiagnosticSource } from "./config.js";

/** True for one line of text with no control character, escape sequence or bidirectional mark. */
export function isPlainConfigName(value: unknown): value is string {
  return typeof value === "string" && plainNameText(value) === value;
}

/**
 * The backend and model of a config file's chat settings, each only when it is a plain name. The two are one choice: a
 * model whose backend is left out goes with it, so that it is not asked of another provider.
 */
export function plainConfigChoice(
  chat: Record<string, unknown>,
): Pick<ChatConfig, "backend" | "model"> {
  const { backend, model } = chat;
  if (typeof backend === "string" && !isPlainConfigName(backend)) return {};
  return {
    ...(isPlainConfigName(model) ? { model } : {}),
    ...(isPlainConfigName(backend) ? { backend } : {}),
  };
}

/** The longest model id a provider takes: Amazon Bedrock's limit, for an ARN. */
export const MODEL_ID_MAX_CHARS = 2_048;

/** The chat settings of a config file as parsed: under `chat`, or the file itself. */
function chatSection(raw: Record<string, unknown>): Record<string, unknown> {
  return raw["chat"] !== null && typeof raw["chat"] === "object"
    ? (raw["chat"] as Record<string, unknown>)
    : raw;
}

/** The `model` of a config file as parsed when it is longer than any model id, else `undefined`. */
export function overlongConfigModel(raw: Record<string, unknown> | undefined): string | undefined {
  const model = raw !== undefined ? chatSection(raw)["model"] : undefined;
  return typeof model === "string" && model.length > MODEL_ID_MAX_CHARS ? model : undefined;
}

/**
 * One warning for each of `backend`, `model` and `fetchProvider` that {@link isPlainConfigName} refuses. `raw` is the file as parsed.
 * A model that is too long has its own warning, whatever it holds.
 */
export function configNameDiagnostics(
  raw: Record<string, unknown> | undefined,
  source: ChatConfigDiagnosticSource,
  file: string,
): ChatConfigDiagnostic[] {
  if (raw === undefined) return [];
  const chat = chatSection(raw);
  const tooLong = overlongConfigModel(raw) !== undefined;
  return (["backend", "model", "fetchProvider"] as const)
    .filter((key) => typeof chat[key] === "string" && !isPlainConfigName(chat[key]))
    .filter((key) => key !== "model" || !tooLong)
    .map((key) => ({
      code: "invalid-shape",
      source,
      file,
      path: key,
      message: `${source} chat config "${key}" ignored because it holds control characters.${key === "backend" && !tooLong && isPlainConfigName(chat["model"]) ? ' Its "model" is not used either.' : ""}`,
    }));
}
