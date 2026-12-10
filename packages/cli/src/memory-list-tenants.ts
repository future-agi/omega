/**
 * What a bare `omega memory list` says about whose records it shows.
 *
 * With no tenant flag, `memory list` is the operator view: it applies no recall law and lists every
 * tenant's records. It keeps doing that, and says so: as the first line of its text output, and as
 * `allTenants: true` in its --json result, so a listing of everything cannot be read as one tenant's.
 * A tenant flag (`--org-id`, `--workspace-id`, `--owner-id` or `--user-id`, `--agent-id`,
 * `--session-id`) narrows the list and drops the line (`allTenants: false`).
 */

/** The first line of a `memory list` that names no tenant. */
export const MEMORY_LIST_ALL_TENANTS_LINE =
  "Listing records of ALL tenants (no --org-id, --workspace-id, --owner-id, --user-id, --agent-id or --session-id given).";

/**
 * The note under `omega memory list` in `omega memory --help` (starts with a newline; two indented lines). Its first
 * sentence is the command's summary in the CLI reference, which reads a note under a usage line as its description.
 */
export const MEMORY_LIST_HELP_NOTE =
  "\n      List memory records. With no --org-id, --workspace-id, --owner-id, --user-id, --agent-id or --session-id it" +
  "\n      lists ALL tenants' records, and its first line says so (with --json: \"allTenants\": true).";
