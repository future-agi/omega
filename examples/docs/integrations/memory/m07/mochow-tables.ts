// Test plumbing for the Mochow examples: an in-process Mochow database, built from the emulator
// source kept beside the driver (never built), holding the two tables the store expects to exist. Pages never show
// this file.
import {
  createFakeMochowTransport,
  type FakeMochowTransport
} from "../../../../../packages/memory/src/backends/memory-mochow-fake.ts";

export const MOCHOW_URL = "http://omega-docs.vdb.bj.baidubce.com";

/** The database the page's Set up step asks for: `<prefix>_records` and `<prefix>_vectors`. */
export function mochowDatabase(database = "omega", prefixes = ["omega_memory"], width = 4): FakeMochowTransport {
  const tables: Record<string, { fields: { fieldName: string; fieldType: string; primaryKey?: boolean; dimension?: number }[] }> = {};
  for (const prefix of prefixes) {
    tables[`${prefix}_records`] = {
      fields: [
        { fieldName: "id", fieldType: "STRING", primaryKey: true },
        { fieldName: "seq", fieldType: "UINT64" },
        { fieldName: "scope", fieldType: "STRING" },
        { fieldName: "record", fieldType: "STRING" }
      ]
    };
    tables[`${prefix}_vectors`] = {
      fields: [
        { fieldName: "id", fieldType: "STRING", primaryKey: true },
        { fieldName: "recordId", fieldType: "STRING" },
        { fieldName: "space", fieldType: "STRING" },
        { fieldName: "embedderId", fieldType: "STRING" },
        { fieldName: "exact", fieldType: "STRING" },
        { fieldName: "vector", fieldType: "FLOAT_VECTOR", dimension: width }
      ]
    };
  }
  return createFakeMochowTransport({ database, tables });
}
