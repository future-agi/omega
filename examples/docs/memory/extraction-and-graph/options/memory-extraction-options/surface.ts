// MemoryExtractionOptions: `tags` become entities, `maxEntities` caps what one text contributes,
// and `resolveAliases: false` turns off fuzzy merging (exact and acronym merges still run).
import { extractMemoryCascade } from "@omega/memory";

const names = async (text: string, options = {}) =>
  (await extractMemoryCascade(text, options)).entities.map((entity) =>
    entity.aliases.length > 0 ? `${entity.name} (+${entity.aliases.join(", ")})` : entity.name
  );

export async function main() {
  const typo = "Kestrel Logistics International and Kestrel Logistics Internationl signed.";
  const acronym = "Acme Payments Group (APG) settles invoices.";
  return {
    tags: await names("every invoice is due in 30 days.", { tags: ["finance"] }), // (1)
    capped: await names("Alpha Corp, Beta Corp, Gamma Corp and Delta Corp.", { maxEntities: 2 }),
    fuzzy: await names(typo), // (2)
    exactOnly: await names(typo, { resolveAliases: false }),
    acronymAlways: await names(acronym, { resolveAliases: false }) // (3)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
