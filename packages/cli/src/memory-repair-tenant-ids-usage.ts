/**
 * The usage line of `omega memory repair-tenant-ids` (S4c round 2), in its own module so that `omega memory --help`, the
 * family inventory and the command read one string, and the inventory imports no store code.
 */
export const MEMORY_REPAIR_TENANT_IDS_USAGE =
  "omega memory repair-tenant-ids [--store .omega/memory.json|memory.db] [--set <memoryId>.<field>=<value>]... [--apply --actor <userId>] [--json]";
