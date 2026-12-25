// The run notice contract (fixtures/run-store-contract-run-notices.ts) against the SQLite store: the reference the
// Postgres store (run-store-run-notices.postgres.test.ts) must match.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runStoreRunNoticeContract } from "../../fixtures/run-store-contract-run-notices.js";
import { studioLineage } from "../lineage/lineage-store.js";
import { StudioDevStore } from "../store/dev-store.js";

runStoreRunNoticeContract("sqlite", async (location, runEvents) => {
  const devStore = await StudioDevStore.open({ location, runtimeLeaseLiveness: true, ...(runEvents === undefined ? {} : { runEvents }) });
  return { store: devStore.records, close: () => devStore.close(), setWebhook: async (runId, webhook) => { devStore.policies.setWebhook(runId, webhook as never); },
    askedRuns: devStore.askedRuns!, setLineage: async (runId, lineage) => { studioLineage(devStore).record(runId, lineage); } };
}, {
  location: async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-run-notices-contract-"));
    return { location: path.join(dir, "studio.sqlite"), cleanup: () => rm(dir, { recursive: true, force: true }) };
  }
});
