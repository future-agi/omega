/**
 * The lifecycle sub-commands `/skills` accepts after the bare status view. Its own module so that the TUI's slash parser
 * can check a verb without loading the `/skills` surface (skills-surface.ts) at chat start.
 */
export const SKILLS_LIFECYCLE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "list",
  "sign",
  "add",
  "install",
  "activate",
  "on",
  "deactivate",
  "off",
  "remove",
  "uninstall",
  "rollback",
  "undo",
  "verify",
]);
