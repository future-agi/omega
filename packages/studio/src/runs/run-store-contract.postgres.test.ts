// The run store contract (fixtures/run-store-contract.ts) against the Postgres store (A7 slice a1): two stores, each with
// its own pool, on one database schema per case, as two replicas share one database. It runs only when
// OMEGA_TEST_POSTGRES_URL names a database (CI's convention); without it the whole suite is reported skipped, never green.
// The URL is never printed: a failing case names its schema only.
import { describe } from "vitest";
import { runStoreContract } from "../../fixtures/run-store-contract.js";
import { createPostgresStudioRunStore, dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
let cases = 0;

describe.skipIf(url === undefined || url === "")("postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  runStoreContract("postgres", async (schema) => {
    const store = await createPostgresStudioRunStore(url!, { schema, max: 4 });
    return { store, close: () => store.close() };
  }, {
    location: async () => {
      const schema = `omega_run_store_contract_${process.pid}_${String(cases += 1)}`;
      return {
        location: schema,
        cleanup: () => dropPostgresStudioRunStoreSchema(url!, schema)
      };
    }
  });
});
