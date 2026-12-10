/**
 * The usage line of `omega memory audit-global` (S4b, ruling 58(a)), in its own module so that `omega memory --help`, the
 * family inventory and the command read one string, and the inventory imports no store code.
 */
export const MEMORY_AUDIT_GLOBAL_USAGE = "omega memory audit-global --tenancy multi-tenant [--store .omega/memory.json|memory.db] [--json]";
