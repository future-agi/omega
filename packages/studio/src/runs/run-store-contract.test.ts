// The run store contract (fixtures/run-store-contract.ts) against the SQLite store: two dev stores opened on one
// SQLite file, as two server processes share one file today. Opened with the a1 lease-liveness flag on, so the lease
// cases (fixtures/run-store-contract-leases.ts) run too; with it off recovery is exactly as before (runtime-lease-flag.test.ts).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runStoreContract } from "../../fixtures/run-store-contract.js";
import { StudioDevStore } from "../store/dev-store.js";

runStoreContract("sqlite", async (location) => {
  const devStore = await StudioDevStore.open({ location, runtimeLeaseLiveness: true });
  return { store: devStore.records, close: () => devStore.close() };
}, {
  location: async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-run-store-contract-"));
    return { location: path.join(dir, "studio.sqlite"), cleanup: () => rm(dir, { recursive: true, force: true }) };
  }
});
