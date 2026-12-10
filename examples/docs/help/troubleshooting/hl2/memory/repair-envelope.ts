// Repair a store whose every search throws "Temporal envelope protocol must be …": list() still
// reads it, so find the records whose envelope has no protocol tag and drop just that key.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { FileMemoryStore } from "@omega/memory";

const PROTOCOL = "omega-memory-temporal/v1";

export async function main(file: string) {
  copyFileSync(file, `${file}.bak`); // (1)
  const bad = (await new FileMemoryStore(file, { encryption: false }).list()) // (2)
    .filter((record) => {
      const envelope = record.metadata?.omegaTemporal as { protocol?: string } | undefined;
      return envelope !== undefined && envelope.protocol !== PROTOCOL;
    })
    .map((record) => record.id);
  const doc = JSON.parse(readFileSync(file, "utf8"));
  for (const record of doc.records) {
    if (bad.includes(record.id)) delete record.metadata.omegaTemporal; // (3)
  }
  writeFileSync(file, JSON.stringify(doc, null, 2));
  return { repaired: bad.length, store: new FileMemoryStore(file, { encryption: false }) };
}
