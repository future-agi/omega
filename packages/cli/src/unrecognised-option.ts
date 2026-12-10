/**
 * How `omega mcp serve` and `omega web` refuse a flag they do not take (lead rulings 410 Q2 and 497 (b) and (2)(iii)).
 *
 * Both printed `unknown flag <the flag as typed>.`, so a value glued to a flag (`--api-key<value>`) or given after `=` was
 * shown whole. The refusal now names the flag only by its position, `an unrecognised option (argument N)`, as
 * `omega code-worker` does (`codeWorkerUnrecognisedOption`), and shows none of its text. For the `=` form of a flag the
 * command declares (`--backend=openai`), it adds the form to give instead, naming only that declared flag, never the value.
 */
import { codeWorkerUnrecognisedOption } from "./code-worker-refusal-names.js";

/** The flags a command declares: `values` take the next argument as their value, `switches` take none. */
export interface DeclaredFlags {
  readonly values: readonly string[];
  readonly switches: readonly string[];
}

/**
 * The refusal of the flag argument `token` at `position` (the first argument after the command name being argument 1):
 * `an unrecognised option (argument 4).`, or for `--<declared>=<value>` `an unrecognised option (argument 2); give
 * --backend and its value as two arguments.` (`give --http alone, as it takes no value.` for a switch).
 */
export function unrecognisedOptionRefusal(token: string, position: number, declared: DeclaredFlags): string {
  const option = codeWorkerUnrecognisedOption(position);
  const equals = token.indexOf("=");
  const name = token.startsWith("--") && equals > 2 ? token.slice(0, equals) : undefined;
  if (name !== undefined && declared.values.includes(name)) return `${option}; give ${name} and its value as two arguments.`;
  if (name !== undefined && declared.switches.includes(name)) return `${option}; give ${name} alone, as it takes no value.`;
  return `${option}.`;
}
