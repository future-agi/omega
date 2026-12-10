// A served cron starts its run through Studio's own run start, which names the run itself. Under
// revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off) the firing's reservation is rebound to the run that started, in one IMMEDIATE transaction
// proving a live lease, so the firing settles once instead of staying claimed and being sent again every tick.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseStudioCronSchedule, studioCronCreatedBy } from "@omega/studio-protocol";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioCronScheduler, StudioCronStore, type StudioCronFiring } from "./crons.js";

const BY = studioCronCreatedBy(`sha256:${"cd".repeat(32)}`);
const DIGEST = "sha256:rev-1";
const runtime = { deploymentId: "dep-1", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" };
const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function admitted(admittedGeneration: () => number = () => 1) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-cron-rebind-"));
  dirs.push(dir);
  const file = path.join(dir, "studio.sqlite");
  const [first, second] = [await StudioDevStore.open({ location: file }), await StudioDevStore.open({ location: file })];
  stores.push(first, second);
  first.revisionOwnership.register(runtime, 60_000);
  first.revisionOwnership.activate(runtime, 0, 1);
  const now = { at: Date.now() };
  const store = new StudioCronStore(first.sqlite, () => now.at);
  const cron = store.create({ threadId: null, entryId: "agent", schedule: parseStudioCronSchedule("* * * * *", "UTC"), request: { input: { text: "tick" } }, createdBy: BY });
  now.at = Date.parse(cron.nextRunAt!) + 1_000;
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  let ids = 0;
  const fire = vi.fn(async (_firing: StudioCronFiring) => ({ runId: "studio-made" }));
  const scheduler = new StudioCronScheduler({ store, fire, clock: () => now.at,
    revision: { runtime, revisionDigest: DIGEST, admittedGeneration, newRunId: () => `reserved-${++ids}` } });
  return { second, cron, fire, scheduler };
}
const firings = (store: StudioDevStore) => store.sqlite.prepare("SELECT state, run_id, reserved_run_id FROM studio_cron_firings").all();
const work = (store: StudioDevStore) => store.sqlite.prepare("SELECT run_id, state FROM studio_revision_work ORDER BY run_id").all();

describe("served cron runs keep their reservation", () => {
  it("a firing whose run started under Studio's own id is rebound to that run and settles once", async () => {
    const { second, fire, scheduler } = await admitted();
    for (let tick = 0; tick < 3; tick++) { scheduler.tick(); await scheduler.idle(); }
    expect(fire).toHaveBeenCalledTimes(1);
    expect(firings(second)).toEqual([{ state: "started", run_id: "studio-made", reserved_run_id: "studio-made" }]);
    expect(work(second)).toEqual([{ run_id: "studio-made", state: "queued" }]);
  });

  it("a run that already has its own accepted work ends the reservation instead of duplicating it", async () => {
    const { second, fire, scheduler } = await admitted();
    second.sqlite.prepare(`INSERT INTO studio_revision_work (deployment_id, run_id, runtime_identity, admitted_generation, attempt_id, thread_id, request_json, revision_digest, accepted_at, state)
      VALUES ('dep-1', 'studio-made', ?, 1, 'studio-made', NULL, '{"kind":"queued"}', ?, 1, 'queued')`).run(JSON.stringify(runtime), DIGEST);
    for (let tick = 0; tick < 3; tick++) { scheduler.tick(); await scheduler.idle(); }
    expect(fire).toHaveBeenCalledTimes(1);
    expect(firings(second)).toEqual([{ state: "started", run_id: "studio-made", reserved_run_id: "studio-made" }]);
    expect(work(second)).toEqual([{ run_id: "reserved-1", state: "cancelled" }, { run_id: "studio-made", state: "queued" }]);
  });

  it("(control) a runtime whose lease ended rebinds nothing and the firing stays for recovery", async () => {
    const { second, fire, scheduler } = await admitted();
    fire.mockImplementationOnce(async () => {
      second.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0").run();
      return { runId: "studio-made" };
    });
    scheduler.tick(); await scheduler.idle();
    expect(firings(second)).toEqual([{ state: "claimed", run_id: null, reserved_run_id: "reserved-1" }]);
  });

  it("a scheduler whose claims stopped on lost admission claims again once compensation makes it current", async () => {
    let current = false;
    const { second, fire, scheduler } = await admitted(() => { if (!current) throw new Error("Revision ownership lost"); return 1; });
    scheduler.tick(); await scheduler.idle();
    expect(fire).not.toHaveBeenCalled();
    current = true; // compensate() re-elected this runtime
    scheduler.tick(); await scheduler.idle();
    expect(fire).toHaveBeenCalledTimes(1);
    expect(firings(second)).toEqual([{ state: "started", run_id: "studio-made", reserved_run_id: "studio-made" }]);
  });
});
