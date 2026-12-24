/** Names of models and backends that a person typed or set in the environment, as plain text before a chat reads them. */
import { chatProviderCatalog } from "../chat/provider-catalog-data.js";
import { plainNameText } from "../chat/terminal-text-sanitizer.js";

const NAME_FLAGS = ["--model", "--backend"] as const;

export interface PlainNames {
  readonly args: readonly string[];
  /** The environment given, or a copy when a model name in it changed. */
  readonly env: NodeJS.ProcessEnv;
  /** The flags and variables whose name changed by more than spaces and line ends around a variable's. Nearly always empty. */
  readonly changed: readonly string[];
}

export function withPlainNames(args: readonly string[], env: NodeJS.ProcessEnv): PlainNames {
  const changed = new Set<string>();
  const plain = (name: string, from: string, trimmed = false): string => {
    if (name.trim() === "") return name; // no name: a chat reads it as one that is not set
    const text = plainNameText(name);
    if (text !== name && !(trimmed && text === name.trim())) changed.add(from);
    return text;
  };
  const plainArgs = args.map((arg, index) => {
    const before = NAME_FLAGS.find((flag) => args[index - 1] === flag);
    if (before !== undefined) return plain(arg, before);
    const inline = NAME_FLAGS.find((flag) => arg.startsWith(`${flag}=`));
    return inline === undefined ? arg : `${inline}=${plain(arg.slice(inline.length + 1), inline)}`;
  });
  const variables: Record<string, string> = {};
  for (const { modelEnv } of chatProviderCatalog()) {
    const name = modelEnv === undefined ? undefined : env[modelEnv];
    if (modelEnv === undefined || name === undefined) continue;
    // The line end that an .env file can leave after a name is no change to report: a chat trims these names.
    const text = plain(name, modelEnv, true);
    if (text !== name) variables[modelEnv] = text;
  }
  return {
    args: plainArgs,
    env: Object.keys(variables).length > 0 ? { ...env, ...variables } : env,
    changed: [...changed],
  };
}

export function plainNamesNotice(changed: readonly string[], command = "chat"): string {
  return `omega ${command}: control characters were removed from the name in ${changed.join(" and ")}.\n`;
}
