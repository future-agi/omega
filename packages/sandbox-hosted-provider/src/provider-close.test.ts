import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostedBackend } from "./backend.js";
import { createDaytonaBackend } from "./daytona.js";
import { createE2BBackend } from "./e2b.js";
import { createHostedSandboxProvider, type HostedSandboxProvider } from "./provider.js";
import { startFakeDaytona, startFakeE2B, type FakeDaytona, type FakeE2B } from "./testing.js";

function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describe.each(["daytona", "e2b"] as const)("%s close()", (service) => {
  let fake: FakeDaytona | FakeE2B;
  let backend: HostedBackend;
  let provider: HostedSandboxProvider;
  const deletePattern = service === "daytona" ? /^DELETE \/api\/sandbox\/[^/]+$/ : /^DELETE \/sandboxes\/[^/]+$/;
  const deletions = () => fake.requests.filter((request) => request.method === "DELETE");

  beforeEach(async () => {
    fake = service === "daytona" ? await startFakeDaytona() : await startFakeE2B();
    backend = service === "daytona"
      ? createDaytonaBackend({ apiKey: fake.apiKey, apiUrl: fake.url })
      : createE2BBackend({ apiKey: fake.apiKey, apiUrl: fake.url, envdUrl: (id) => `${fake.url}/envd/${id}` });
    provider = createHostedSandboxProvider({ backend });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // Dispose the local fixture even when an assertion intentionally exposes a deletion leak.
    await fake?.close();
  });

  it("retries a transient deletion failure without reopening work or breaking workspace destruction", async () => {
    const workspace = await provider.createWorkspace();
    const id = await provider.sandboxId();
    expect(fake.sandboxes.get(id)?.createBody).toMatchObject(service === "daytona"
      ? { ttlMinutes: 60, autoStopInterval: 30, autoDeleteInterval: 0 }
      : { timeout: 1800 });
    fake.inject({ pattern: deletePattern, status: 503 });

    await expect(provider.close()).rejects.toMatchObject({ reason: "unavailable", status: 503 });
    expect(fake.sandboxes.has(id)).toBe(true);
    expect(deletions()).toHaveLength(1);
    const requestsAfterFailure = fake.requests.length;
    await expect(provider.sandboxId()).rejects.toMatchObject({ code: "invalid_workspace" });
    await expect(provider.createWorkspace()).rejects.toMatchObject({ code: "invalid_workspace" });
    await expect(provider.exec(workspace, { command: "true" })).rejects.toMatchObject({ code: "invalid_workspace" });
    await expect(provider.files(workspace)).rejects.toMatchObject({ code: "invalid_workspace" });
    await expect(provider.destroyWorkspace(workspace)).resolves.toBeUndefined();
    await expect(provider.destroyWorkspace(workspace)).resolves.toBeUndefined();
    expect(fake.requests).toHaveLength(requestsAfterFailure);

    await provider.close();
    expect(fake.sandboxes.has(id)).toBe(false);
    expect(deletions()).toHaveLength(2);
    expect(deletions()[1]?.path).toBe(deletions()[0]?.path);
    await provider.close();
    await expect(provider.destroyWorkspace(workspace)).resolves.toBeUndefined();
    expect(deletions()).toHaveLength(2);
  });

  it("keeps both concurrent callers pending until one removal succeeds", async () => {
    const id = await provider.sandboxId();
    const entered = gate();
    const finish = gate();
    const remove = backend.remove.bind(backend);
    const spy = vi.spyOn(backend, "remove").mockImplementationOnce(async (sandboxId) => {
      entered.release();
      await finish.promise;
      await remove(sandboxId);
    });
    const settled: string[] = [];
    const first = provider.close().then(() => { settled.push("first"); });
    const second = provider.close().then(() => { settled.push("second"); });
    const both = Promise.all([first, second]);
    await entered.promise;
    try {
      expect(settled).toEqual([]);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(id);
      expect(fake.sandboxes.has(id)).toBe(true);
    } finally {
      finish.release();
      await both;
    }
    expect(settled.sort()).toEqual(["first", "second"]);
    expect(fake.sandboxes.has(id)).toBe(false);
    expect(deletions()).toHaveLength(1);
    await provider.close();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("rejects every close while deletion keeps failing, rather than silently succeeding", async () => {
    const id = await provider.sandboxId();
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      fake.inject({ pattern: deletePattern, status: 403 });
      await expect(provider.close()).rejects.toMatchObject({ reason: "forbidden", status: 403 });
      expect(fake.sandboxes.has(id)).toBe(true);
      expect(deletions()).toHaveLength(attempt);
      expect(deletions().every((request) => request.path === deletions()[0]?.path)).toBe(true);
    }
  });

  it("reports the same failed attempt to concurrent callers and coalesces their retry", async () => {
    const id = await provider.sandboxId();
    const entered = gate();
    const finish = gate();
    const remove = backend.remove.bind(backend);
    const spy = vi.spyOn(backend, "remove").mockImplementationOnce(async (sandboxId) => {
      entered.release();
      await finish.promise;
      await remove(sandboxId);
    });
    fake.inject({ pattern: deletePattern, status: 503 });
    const both = Promise.allSettled([provider.close(), provider.close()]);
    await entered.promise;
    finish.release();
    const outcomes = await both;
    expect(outcomes[0]).toMatchObject({ status: "rejected", reason: { reason: "unavailable", status: 503 } });
    expect(outcomes[1]).toMatchObject({ status: "rejected" });
    if (outcomes[0]!.status === "rejected" && outcomes[1]!.status === "rejected") {
      expect(outcomes[1]!.reason).toBe(outcomes[0]!.reason);
    }
    expect(spy).toHaveBeenCalledTimes(1);
    expect(fake.sandboxes.has(id)).toBe(true);

    await Promise.all([provider.close(), provider.close()]);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(deletions()).toHaveLength(2);
    expect(fake.sandboxes.has(id)).toBe(false);
  });

  it("waits for an in-flight creation, then deletes its sandbox", async () => {
    const finish = gate();
    const create = backend.create.bind(backend);
    vi.spyOn(backend, "create").mockImplementationOnce(async () => {
      await finish.promise;
      return create();
    });
    const creating = provider.sandboxId();
    const closing = provider.close();
    const both = Promise.all([creating, closing]);
    finish.release();
    const [id] = await both;
    expect(fake.sandboxes.has(id)).toBe(false);
    expect(deletions()).toHaveLength(1);
    await expect(provider.sandboxId()).rejects.toMatchObject({ code: "invalid_workspace" });
    await provider.close();
    expect(deletions()).toHaveLength(1);
  });

  it("does not delete or retry creation when in-flight creation fails without an id", async () => {
    const finish = gate();
    const failure = new Error("creation failed before returning an id");
    const create = vi.spyOn(backend, "create").mockImplementationOnce(async () => {
      await finish.promise;
      throw failure;
    });
    const both = Promise.allSettled([provider.sandboxId(), provider.close()]);
    finish.release();
    expect(await both).toEqual([
      { status: "rejected", reason: failure },
      { status: "fulfilled", value: undefined }
    ]);
    await expect(provider.close()).resolves.toBeUndefined();
    await expect(provider.sandboxId()).rejects.toMatchObject({ code: "invalid_workspace" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(fake.requests).toHaveLength(0);
  });

  it("closes an unused provider without creating a sandbox", async () => {
    await Promise.all([provider.close(), provider.close()]);
    await expect(provider.close()).resolves.toBeUndefined();
    await expect(provider.createWorkspace()).rejects.toMatchObject({ code: "invalid_workspace" });
    expect(fake.requests).toHaveLength(0);
  });
});
