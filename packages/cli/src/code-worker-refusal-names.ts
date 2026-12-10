/**
 * How a refusal of `omega code-worker`, or of its REPL, names what it refuses (lead rulings 244 and 287): a flag or a
 * command word only by a name the CLI declares, and never by any character of text it does not declare, since a value
 * can be a secret (a passphrase of lowercase words is shaped like a flag's name or a command word), and the refusal is
 * printed, and in the REPL written to the session packet on disk. A value given as its own argument
 * (`--max-turns <value>`) is not repeated either, and an environment variable named on the command line is shown only
 * when it is shaped like one.
 *
 * A value can be glued to its flag: `--api-key=<key>`, `--api-key"<key>"` (a quoted value, or a REPL word whose
 * quote starts after the name), or `--api-key<key>` with no separator at all. The name is the longest run of
 * letters, digits and `-` after the dashes. It is shown only when `omega code-worker` declares it
 * (`CODE_WORKER_DECLARED_FLAGS`) and the token ends there or goes on with `=`, a quote or a space; no other name is
 * shown, whatever ends it, a short flag (`-n`) among them (lead rulings 273 and 287). Otherwise text glued to a
 * declared name is named by that name and "with text glued to it (not shown)", and else the refusal says "an
 * unrecognised option" and its position in the argument list ({@link codeWorkerUnrecognisedOption}). A command word
 * is shown only when it is one the caller declares, or a declared flag's name; text glued to a declared command word
 * is named by that word and "with text glued to it (not shown)". So the only text a refusal names is the CLI's own.
 */
import { CODE_WORKER_DECLARED_FLAGS } from "./code-worker-declared-flags.js"; import { regExpTest } from "./own-fields.js";
/** An environment variable name a message may show: capital letters, digits and `_`. */
const SHOWN_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SHOWN_MAX = 64;

/** The longest of `names`, `shortest` characters or more, that `token` starts with and runs on from, the text after it not starting with `-`. */
function gluedDeclaredName(token: string, names: ReadonlySet<string>, shortest: number): string | undefined {
  for (let end = token.length - 1; end >= shortest; end -= 1) {
    if (token.charAt(end) !== "-" && names.has(token.slice(0, end))) return token.slice(0, end);
  }
  return undefined;
}

/**
 * The declared flag `token` starts with and runs on from, when the text after it does not start with `-` (which would
 * make it a longer name, not a value): the longest such, or `undefined`. `--api-key<key>` gives `--api-key`;
 * `--server-foo` gives `undefined`, though `--server` is declared.
 */
export function codeWorkerGluedDeclaredFlag(token: string): string | undefined {
  return gluedDeclaredName(token, CODE_WORKER_DECLARED_FLAGS, 3);
}

/**
 * The name a message may give the flag argument `token`: its flag-name prefix when `omega code-worker` declares it and
 * the token ends there or goes on with `=`, a quote or a space, else `undefined`. `--api-key`, `--api-key=<key>`,
 * `--api-key"<key>"` and `--api-key <key>` give `--api-key`; `--api-key<key>`, and any name the CLI does not declare
 * (`--apikey<words>=x`, `-n`), give `undefined`.
 */
export function codeWorkerShownFlagName(token: string): string | undefined {
  const name = regExpExec(/^--?[A-Za-z0-9][A-Za-z0-9-]*/, token)?.[0];
  if (name === undefined || !CODE_WORKER_DECLARED_FLAGS.has(name)) return undefined;
  const after = token.charAt(name.length);
  return after === "" || after === "=" || after === "\"" || after === "'" || regExpTest(/\s/, after) ? name : undefined;
}

/**
 * The position of `rest[index]` in the argument list, where `rest` holds the arguments after the subcommand of
 * `omega code-worker` (or after a REPL slash command), and that subcommand (or slash command) is argument 1.
 */
export function codeWorkerArgumentPosition(index: number): number {
  return index + 2;
}

/** How a refusal names an option it cannot name: by its position, never by any part of its text. */
export function codeWorkerUnrecognisedOption(position: number): string {
  return `an unrecognised option (argument ${position})`;
}

/**
 * How a message names the flag argument `token`: its declared flag name; the name and `with text glued to it (not
 * shown)` when a quote or a space follows the name, or when text with no separator follows a declared name; or `what`
 * when no declared name starts it, which every caller gives as {@link codeWorkerUnrecognisedOption} of the token's
 * position. `=` and the value after it, and a name the CLI does not declare, are never shown.
 */
export function codeWorkerFlagForMessage(token: string, what = "an unrecognised option"): string {
  const name = codeWorkerShownFlagName(token);
  if (name !== undefined) {
    const after = token.charAt(name.length);
    return after === "" || after === "=" ? name : `${name} with text glued to it (not shown)`;
  }
  const declared = codeWorkerGluedDeclaredFlag(token);
  return declared !== undefined ? `${declared} with text glued to it (not shown)` : what;
}

/**
 * The name a message may give a command word `token`: a declared flag's name ({@link codeWorkerShownFlagName}), or
 * the whole token when it is one of `commands`, the command words the caller declares; `undefined` otherwise, as for
 * `bogus`, `status<words>` and `status<uuid>` (lead ruling 287: a word of letters is a passphrase's shape, so a word
 * is shown only from a closed list).
 */
export function codeWorkerShownCommandName(token: string, commands: ReadonlySet<string>): string | undefined {
  if (token.startsWith("-")) return codeWorkerShownFlagName(token);
  return commands.has(token) ? token : undefined;
}

/**
 * How an unknown-command refusal names the command word `token`: by {@link codeWorkerShownCommandName}; else, when it
 * starts with one of `commands` and runs on from it (the text after it not starting with `-`), by that command and
 * `with text glued to it (not shown)`, its position and its declared part; else `undefined`.
 * `status<words>` gives `status with text glued to it (not shown)`; `bogus` and `<words>` give `undefined`.
 */
export function codeWorkerCommandForMessage(token: string, commands: ReadonlySet<string>): string | undefined {
  const name = codeWorkerShownCommandName(token, commands);
  if (name !== undefined || token.startsWith("-")) return name;
  const declared = gluedDeclaredName(token, commands, 1);
  return declared !== undefined ? `${declared} with text glued to it (not shown)` : undefined;
}

/**
 * The name a message may give an environment variable named on the command line (`--api-key-env NAME`,
 * `--server-api-key-env NAME`): `NAME` when it is shaped like one (capital letters, digits and `_`), else
 * `undefined`, since a key given in its place would be shown.
 */
export function codeWorkerShownEnvName(name: string): string | undefined {
  return name.length <= SHOWN_MAX && regExpTest(SHOWN_ENV_NAME, name) ? name : undefined;
}

const ENV_NAME_NOT_SHOWN = "its name is not shown, as it is not made of capital letters, digits and _";

/** The refusal when `--server-api-key-env NAME` names a variable that is not set; `NAME` is shown only when shaped like one. */
export function codeWorkerServerApiKeyEnvMessage(envName: string): string {
  const shown = codeWorkerShownEnvName(envName);
  return shown !== undefined
    ? `Environment variable ${shown} is required by --server-api-key-env.`
    : `The environment variable --server-api-key-env names is required; ${ENV_NAME_NOT_SHOWN}.`;
}

/** The refusal when the provider's key variable (`--api-key-env NAME`, or the provider's default) is not set. */
export function codeWorkerMissingKeyEnvMessage(envName: string): string {
  const shown = codeWorkerShownEnvName(envName);
  const missing = shown !== undefined ? `Missing ${shown}` : `Missing the environment variable --api-key-env names (${ENV_NAME_NOT_SHOWN})`;
  return `${missing}. Set it, pass --api-key-env, or run with --provider echo for a local smoke test.`;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { regExpExec } from "./own-fields.js";
