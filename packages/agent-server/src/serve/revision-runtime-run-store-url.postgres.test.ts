// A managed runtime's authority on a Postgres run store: election, lease renewal, standing, compensation, the front's tickets, the overlap
// control routes and the restart evidence all run through the store's revision ledger. Runs only when OMEGA_TEST_POSTGRES_URL names a
// database; without it the cases are reported skipped, never green. The URL is never printed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openPostgresRevisionLedger } from "@omega/studio";
import { createRevisionOverlapControl } from "./revision-overlap-control.js";
import { createRevisionRuntime, readRevisionAdmissionGenerationFromUrl } from "./revision-runtime.js";
import { serveAdmission } from "./revision-staging.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const cleanups: Array<() => Promise<unknown> | void> = [];
const stamp = (revision: number) => ({ name: "runtime-url-fixture", revision });

async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
}

describe.skipIf(url === undefined || url === "")("managed runtime on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => { vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1"); await dropSchema(); });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const close of cleanups.splice(0).reverse()) await close();
  });

  it("elects through the ledger, then verifies, reports its standing, serves tickets and answers the overlap routes", async () => {
    const ledger = await openPostgresRevisionLedger(url!);
    cleanups.push(() => ledger.close());
    const runtime = createRevisionRuntime(stamp(1), { expectedAdmissionGeneration: 0 });
    cleanups.push(() => runtime.stop());
    await runtime.startAsync({ revisionLedger: ledger }, () => undefined);
    expect(await runtime.verify()).toBe(1);
    expect(await runtime.standingAsync()).toBe("current");
    expect((await ledger.readRevisionEvidence("runtime-url-fixture")).admission).toMatchObject({ generation: 1, owner: JSON.stringify(runtime.identity) });
    expect(() => runtime.check()).toThrow("Revision ownership lost"); // the synchronous gate is a SQLite store's

    const admission = serveAdmission({ revisionLedger: ledger }, runtime)!;
    const requestId = await admission.issue();
    expect(requestId).not.toBe("switching");
    expect((await ledger.pendingAdmissionTickets("runtime-url-fixture")).map((row) => row.requestId)).toEqual([requestId]);
    await admission.settle(requestId, true);
    expect(await ledger.pendingAdmissionTickets("runtime-url-fixture")).toEqual([]);

    const control = createRevisionOverlapControl(() => ({ revisionLedger: ledger }));
    expect(await control.admission("runtime-url-fixture")).toEqual({ generation: 1, identity: JSON.stringify(runtime.identity) });
    expect(await control.capability()).toMatchObject({ present: true, store: { kind: "postgres" } });
    expect(await control.drained("runtime-url-fixture", runtime.identity)).toBe(true);

    await runtime.revokeAsync();
    await expect(ledger.ownership.observe(runtime.identity, 1)).rejects.toThrow("Revision ownership lost");
  }, 60_000);

  it("a later candidate's election supersedes the boot, and compensation re-elects it", async () => {
    const ledger = await openPostgresRevisionLedger(url!);
    cleanups.push(() => ledger.close());
    const first = createRevisionRuntime(stamp(1), { expectedAdmissionGeneration: 0 });
    const second = createRevisionRuntime(stamp(2), { expectedAdmissionGeneration: 1 });
    cleanups.push(() => first.stop(), () => second.stop());
    await first.startAsync({ revisionLedger: ledger }, () => undefined);
    await second.startAsync({ revisionLedger: ledger }, () => undefined, 1, "cutover");
    expect(await first.standingAsync()).toBe("superseded");
    await expect(first.verify()).rejects.toThrow("Revision ownership lost");
    expect(await second.verify()).toBe(2);
    // The first boot, still holding a live lease, takes the admission back under an exact compensation request.
    // Two overlapping tries of the same request (a client that timed out and asked again) both end with the one election.
    const request = { operationId: "undo", runtime: first.identity, candidate: second.identity, expectedAdmissionGeneration: 2 } as never;
    const receipts = await Promise.all([first.compensateAsync(request), first.compensateAsync(request)]);
    for (const receipt of receipts) expect(receipt).toMatchObject({ phase: "active", committedAdmissionGeneration: 3 });
    expect(await first.standingAsync()).toBe("current");
  }, 60_000);

  it("reads restart evidence from the database, and creates nothing when the database was never opened", async () => {
    expect(await readRevisionAdmissionGenerationFromUrl(url!, stamp(1))).toBeUndefined();
    const ledger = await openPostgresRevisionLedger(url!);
    cleanups.push(() => ledger.close());
    const runtime = createRevisionRuntime(stamp(1), { expectedAdmissionGeneration: 0 });
    cleanups.push(() => runtime.stop());
    await runtime.startAsync({ revisionLedger: ledger }, () => undefined);
    expect(await readRevisionAdmissionGenerationFromUrl(url!, stamp(1))).toBe(1);
    expect(await readRevisionAdmissionGenerationFromUrl(url!, stamp(2))).toBeUndefined();
  }, 60_000);
});
