// Deterministic transport fixtures; production client validation/deadlines. Run on the rig only.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DockerResult, DockerRunner } from "./docker-runner.js";
import { readActiveStateForRefresh, revisionControlExec, type ActivationReceipt } from "./revision-control-client.js";

const id = "a".repeat(64), credential = `revision-control-${"c".repeat(43)}`;
const runtime = { deploymentId: "refresh-fixture", revision: 2, runtimeId: "restarted-runtime", incarnation: "restarted-boot" };
const expected = { deploymentId: runtime.deploymentId, revision: runtime.revision, minAdmissionGeneration: 7 };
const receipt: ActivationReceipt = { phase: "active", operationId: "restart-restarted-boot", runtime, committedAdmissionGeneration: 8 };
const reply = (body: unknown, status = 200): DockerResult => ({ code: 0, stdout: JSON.stringify({ status, body }), stderr: "" });
afterEach(() => vi.useRealTimers());

describe("active state refresh without the obsolete activation request", () => {
  it.each([7, 8, 12])("accepts the same revision's monotonic generation %s through authenticated state", async generation => {
    const body = { ...receipt, committedAdmissionGeneration: generation };
    const docker = vi.fn<DockerRunner>(async () => reply(body));
    await expect(readActiveStateForRefresh(docker, id, 8791, credential, expected)).resolves.toEqual(body);
    const [args, options] = docker.mock.calls[0]!;
    expect(args.slice(0, 5)).toEqual(["exec", "-i", "-u", "0", id]);
    expect(args.slice(-2)).toEqual(["state", "8791"]);
    expect(args.join(" ")).not.toContain(credential);
    expect(JSON.parse(options!.input as string)).toEqual({ credential });
    expect(options?.env).toBeUndefined();
    expect(options?.timeoutMs).toBe(3000);
  });

  it.each(["bootstrap", "restart"])("accepts only the %s operation bound to the receipt's own incarnation", async kind => {
    const identity = { ...runtime, runtimeId: "new-runtime", incarnation: "new-boot" };
    const body = { ...receipt, runtime: identity, operationId: `${kind}-${identity.incarnation}` };
    await expect(readActiveStateForRefresh(async () => reply(body), id, 8791, credential, expected)).resolves.toEqual(body);
    await expect(readActiveStateForRefresh(async () => reply({ ...body, operationId: `${kind}-${runtime.incarnation}` }),
      id, 8791, credential, expected)).rejects.toMatchObject({ name: "RevisionControlError", outcome: "rejected" });
  });

  it.each([
    { ...receipt, phase: "prepared", protocol: 1 },
    { ...receipt, phase: "activating" },
    { ...receipt, phase: "ownership-lost" },
    { ...receipt, runtime: { ...runtime, deploymentId: "other-deployment" } },
    { ...receipt, runtime: { ...runtime, revision: 3 } },
    { ...receipt, runtime: { ...runtime, runtimeId: "" } },
    { ...receipt, runtime: { ...runtime, incarnation: "" } },
    { ...receipt, operationId: "" },
    ...["activation-request", "bootstrap-other-boot", "restart-other-boot", "bootstrap-", "restart-",
      `bootstrap-${runtime.incarnation}-suffix`, `restart-${runtime.incarnation}-suffix`, `prefix-restart-${runtime.incarnation}`]
      .map(operationId => ({ ...receipt, operationId })),
    { ...receipt, committedAdmissionGeneration: 6 },
    { ...receipt, committedAdmissionGeneration: "8" },
    { ...receipt, committedAdmissionGeneration: 8.5 },
    { ...receipt, committedAdmissionGeneration: Number.MAX_SAFE_INTEGER },
    { phase: "active", runtime }, null
  ])("rejects invalid or stale state as rejected: %j", async body => {
    await expect(readActiveStateForRefresh(async () => reply(body), id, 8791, credential, expected))
      .rejects.toMatchObject({ name: "RevisionControlError", outcome: "rejected" });
  });

  it("requires own expected identity and generation before any transport call", async () => {
    const docker = vi.fn<DockerRunner>();
    const inherited = Object.create({ get minAdmissionGeneration() { throw new Error("inherited getter read"); } });
    Object.assign(inherited, { deploymentId: runtime.deploymentId, revision: runtime.revision });
    for (const invalid of [Object.create(expected), inherited, { ...expected, minAdmissionGeneration: -1 },
      { ...expected, minAdmissionGeneration: NaN }, { ...expected, minAdmissionGeneration: 0 }, { ...expected, revision: 0 }]) {
      await expect(readActiveStateForRefresh(docker, id, 8791, credential, invalid))
        .rejects.toMatchObject({ name: "RevisionControlError", outcome: "rejected" });
    }
    expect(docker).not.toHaveBeenCalled();
  });

  it("retains existing request-bound state validation", async () => {
    const docker: DockerRunner = async () => reply(receipt);
    await expect(revisionControlExec(docker, id, 8791, credential, expected, "state"))
      .rejects.toMatchObject({ outcome: "rejected" });
    await expect(revisionControlExec(docker, id, 8791, credential, expected, "state", {
      operationId: "old-activation", runtime: { ...runtime, runtimeId: "old-runtime", incarnation: "old-boot" }, expectedAdmissionGeneration: 6
    })).rejects.toMatchObject({ outcome: "rejected" });
    await expect(readActiveStateForRefresh(docker, id, 8791, credential, expected)).resolves.toEqual(receipt);
  });

  it("maps failures and deadline expiry to rejected without transport diagnostics", async () => {
    for (const docker of [async () => reply(receipt, 409), async () => ({ code: 0, stdout: "not-json", stderr: credential }),
      async () => { throw new Error(credential); }] satisfies DockerRunner[]) {
      await expect(readActiveStateForRefresh(docker, id, 8791, credential, expected))
        .rejects.toMatchObject({ outcome: "rejected", message: expect.not.stringContaining(credential) });
    }
    vi.useFakeTimers();
    const pending = readActiveStateForRefresh(async () => new Promise<DockerResult>(() => undefined), id, 8791, credential, expected)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3001);
    expect(await pending).toMatchObject({ outcome: "rejected" });
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Row 41 R03: an exact-anchored state read never substitutes a competing incarnation or fresh generation.
describe("row41 R03 anchored state fence", () => {
  it("Competing same-revision incarnation loses original fence; no fresh-generation substitution", async () => {
    const client = await import("./revision-control-client.js") as typeof import("./revision-control-client.js") & {
      readAnchoredState(docker: DockerRunner, id: string, port: number, credential: string, anchor: unknown, timeoutMs?: number): Promise<ActivationReceipt> };
    const request = { operationId: "k-restart", runtime, expectedAdmissionGeneration: 7 };
    const exact = { protocol: 1, phase: "active", operationId: "k-restart", runtime, committedAdmissionGeneration: 8 };
    await expect(client.readAnchoredState(async () => reply(exact), id, 8791, credential, request)).resolves.toMatchObject({ committedAdmissionGeneration: 8 });
    const competitor = { ...runtime, runtimeId: "competing-runtime", incarnation: "competing-boot" };
    for (const body of [{ ...exact, runtime: competitor, operationId: `restart-${competitor.incarnation}`, committedAdmissionGeneration: 9 },
      { ...exact, runtime: competitor }, { ...exact, operationId: `restart-${runtime.incarnation}`, committedAdmissionGeneration: 9 },
      { ...exact, committedAdmissionGeneration: 9 }]) {
      // The legacy refresh reader would take these as fresher authority; the anchored read refuses them.
      await expect(client.readAnchoredState(async () => reply(body), id, 8791, credential, request))
        .rejects.toMatchObject({ name: "RevisionControlError", outcome: "rejected", authorityMoved: true });
    }
    await expect(readActiveStateForRefresh(async () => reply({ ...exact, runtime: competitor, operationId: `restart-${competitor.incarnation}`, committedAdmissionGeneration: 9 }),
      id, 8791, credential, expected)).resolves.toMatchObject({ committedAdmissionGeneration: 9 });
    // Real store: the competitor's CAS wins first; the original request's fence loses and is never rebased.
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = (await import("node:path")).default;
    const { StudioDevStore } = await import("@omega/studio");
    const dir = await mkdtemp(path.join(tmpdir(), "omega-r03-fence-"));
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    try {
      const original = { ...runtime, runtimeId: "original-runtime", incarnation: "original-boot" };
      for (const boot of [original, runtime, competitor]) store.revisionOwnership.register(boot, 60_000);
      store.revisionOwnership.activate(original, 0, 1, undefined, { operationId: "k-original", expectedOwner: null });
      expect(store.revisionOwnership.activate(competitor, 1, 1, undefined, { operationId: "k-competitor", expectedOwner: original })).toBe(2);
      expect(() => store.revisionOwnership.activate(runtime, 1, 1, undefined, { operationId: "k-restart", expectedOwner: original })).toThrow();
      expect(() => store.revisionOwnership.activate(runtime, 2, 1, undefined, { operationId: "k-restart", expectedOwner: original })).toThrow();
      expect(store.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_admission_ledger WHERE operation_id = 'k-restart'").get()?.n).toBe(0);
    } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
  });
});
