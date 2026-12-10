/**
 * @module connectors/oss-registry/namespace
 *
 * The MCP Registry namespace of servers Future AGI publishes, in ONE constant. The shared connector
 * catalog names such a server `<namespace>/<id>` (its server.json `name`). The namespace is
 * the reverse-DNS of the company domain; a pinned input that names
 * a Future AGI server under any other reverse-DNS spelling is a stale generation and fails
 * `checkRegistryNames`. Names other publishers registered (a vendor's upstream server, such as
 * `app.linear/linear`) are theirs and are not checked.
 *
 * No other file in this generator, its tests or its outputs may spell the namespace: they import it.
 */

/** The registry namespace (reverse-DNS of the publisher's domain). */
export const REGISTRY_NAMESPACE = "com.futureagi";

/** An MCP Registry server name: `<reverse-dns>/<name>`. */
const REGISTRY_NAME = /^[a-z0-9]+(?:\.[a-z0-9-]+)+\/[A-Za-z0-9._-]+$/;

/** Keys whose string value is a registry name when it has the registry-name shape. */
const NAME_KEYS = new Set(["registryName", "name"]);

/** The publisher label every spelling of the company's reverse-DNS shares. */
const COMPANY_LABEL = REGISTRY_NAMESPACE.split(".").at(-1);

/** Whether `name`'s reverse-DNS part claims the company as its publisher. */
function claimsCompany(name) {
  return name.split("/")[0].split(".").includes(COMPANY_LABEL);
}

/**
 * Every registry-shaped name in `value` (any depth) that claims the company as publisher but is not
 * under `namespace`, as `{ path, name }`. Display names ("GitHub") never match the shape, and other
 * publishers' names are not the company's to fix, so neither is reported.
 */
export function foreignRegistryNames(value, namespace = REGISTRY_NAMESPACE, path = "$") {
  const out = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => out.push(...foreignRegistryNames(item, namespace, `${path}[${index}]`)));
    return out;
  }
  if (value === null || typeof value !== "object") return out;
  for (const [key, item] of Object.entries(value)) {
    const at = `${path}.${key}`;
    if (NAME_KEYS.has(key) && typeof item === "string" && REGISTRY_NAME.test(item)) {
      if (claimsCompany(item) && !item.startsWith(`${namespace}/`)) out.push({ path: at, name: item });
      continue;
    }
    out.push(...foreignRegistryNames(item, namespace, at));
  }
  return out;
}

/** Throw when `doc` (a pinned input, named `label`) carries a registry name outside the namespace. */
export function checkRegistryNames(doc, label, namespace = REGISTRY_NAMESPACE) {
  const foreign = foreignRegistryNames(doc, namespace);
  if (foreign.length > 0) {
    const list = foreign.map((entry) => `${entry.path} = ${entry.name}`).join(", ");
    throw new Error(`${label}: registry names must be under ${namespace}/: ${list}`);
  }
}
