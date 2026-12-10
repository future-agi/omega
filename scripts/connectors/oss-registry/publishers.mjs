/**
 * @module connectors/oss-registry/publishers
 *
 * Who may publish a server the open catalog names (the community-package policy):
 * the vendor, the MCP project (a maintained reference server), or Future AGI. A community package,
 * a partner provider or an archived reference server is never listed. Its own module so the
 * catalog, its sign-in gate and the recipes read one constant without importing each other.
 */
export const ALLOWED_PUBLISHERS = Object.freeze(["vendor", "reference", "futureagi"]);
