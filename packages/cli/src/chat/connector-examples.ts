import { CONNECTOR_CATALOG } from "./connector-recipes.generated.js";
import type { ConnectorCatalogEntry } from "./connectors.js";

/**
 * App names that onboarding copy may show as examples, read from the generated connector catalog so
 * the copy can never promise an app whose recipe was withdrawn (community-package policy) or name one a later bundle drops.
 * Reads the generated data module directly: `connectors.ts` pulls in the MCP config writer, which the
 * onboarding text never needs.
 */

type ConnectorCategory = ConnectorCatalogEntry["category"];

/** Labels of the catalog's recipes in `categories`, in catalog order, at most `limit` of them. */
export function connectorExampleLabels(
  categories: readonly ConnectorCategory[],
  limit = Number.POSITIVE_INFINITY,
  catalog: readonly ConnectorCatalogEntry[] = CONNECTOR_CATALOG
): readonly string[] {
  return catalog
    .filter((entry) => categories.includes(entry.category))
    .map((entry) => entry.label)
    .slice(0, limit);
}

/** `a`, `a & b`, `a, b & c`: the joining onboarding copy uses. Empty for no labels. */
export function joinExampleLabels(labels: readonly string[]): string {
  if (labels.length <= 1) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} & ${labels[labels.length - 1]}`;
}
