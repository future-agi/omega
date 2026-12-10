import { RELEASE_SUBCOMMAND_FLAGS } from "./release-flag-table.js";

/**
 * The subcommand's name in the usage lines (its first dispatch name), for a name or alias;
 * undefined for an unknown one. Kept separate from `release-subcommand-flags.ts` so help
 * rendering (`help-family-filter.ts` -> `cli-subcommand-help.ts`) never pulls `strict-flags.ts`
 * or `@omega/core`.
 */
export function releaseSubcommandName(command: string | undefined): string | undefined {
  if (command === undefined) return undefined;
  if (Object.hasOwn(RELEASE_SUBCOMMAND_FLAGS, command)) return command;
  return Object.keys(RELEASE_SUBCOMMAND_FLAGS).find((name) =>
    RELEASE_SUBCOMMAND_FLAGS[name]!.aliases.includes(command)
  );
}
