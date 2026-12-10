// A durable thread release that fails must not leave the in-process thread queue waiting forever.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";
import { admitOnThread, threadsBeingAdmitted } from "./thread-admission.js";

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = { deploymentId: "dep-1", revision: 1, runtimeId: "runtime-1", incarnation: "boot-1" };
async function admitted(flag = true) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-review-r1-release-"));
  dirs.push(dir);
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runEvents: { environment: "preview", revision: 1 } });
  stores.push(store);
  store.revisionOwnership.register(runtime, 60_000);
  store.revisionOwnership.activate(runtime, 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", flag ? "1" : "0"); // unset is on now: the off arm names =0
  return store;
}
const verdict = (promise: Promise<unknown>) => Promise.race([
  promise.then(() => "admitted", (error: { code?: string }) => error.code ?? "error"),
  new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 1500))]);
/** Makes the durable release (the DELETE on the reservation table) fail once, as SQLITE_BUSY or a closed store would. */
function failRelease(store: StudioDevStore) {
  const prepare = store.sqlite.prepare.bind(store.sqlite);
  let failed = false;
  vi.spyOn(store.sqlite, "prepare").mockImplementation(((sql: string) => {
    if (!failed && sql.startsWith("DELETE FROM studio_thread_admission")) { failed = true; throw new Error("database is locked"); }
    return prepare(sql);
  }) as typeof store.sqlite.prepare);
}

describe("thread admission release", () => {
  it("a failed durable release still frees the in-process thread queue", async () => {
    const store = await admitted();
    const release = await admitOnThread(store, "thread-1", runtime);
    failRelease(store);
    const emitted = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    release();
    // The queue moved on: the next start is answered (refused here, the durable row is still held), it does not wait forever.
    expect(await verdict(admitOnThread(store, "thread-1", runtime))).toBe("thread_busy");
    expect(threadsBeingAdmitted(store)).toBe(0);
    expect(emitted).toHaveBeenCalledWith(expect.stringContaining("release"), expect.objectContaining({ code: "OMEGA_THREAD_ADMISSION_RELEASE" }));
    expect(JSON.stringify(emitted.mock.calls)).not.toContain("database is locked");
  });

  it("(control) a successful durable release frees the thread for the next start", async () => {
    const store = await admitted();
    const release = await admitOnThread(store, "thread-1", runtime);
    release();
    release();
    expect(await verdict(admitOnThread(store, "thread-1", runtime))).toBe("admitted");
  });

  it("(control) with the flag off the release is process-local and unchanged", async () => {
    const store = await admitted(false);
    const release = await admitOnThread(store, "thread-1", runtime);
    release();
    expect(await verdict(admitOnThread(store, "thread-1", runtime))).toBe("admitted");
    expect(threadsBeingAdmitted(store)).toBe(1);
  });
});
