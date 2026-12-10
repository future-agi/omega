import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDaytonaBackend } from "./daytona.js";
import { createE2BBackend } from "./e2b.js";
import { createHostedSandboxProvider, type HostedSandboxProvider } from "./provider.js";
import { createDaytonaSandbox, createE2BSandbox, createHostedSandbox } from "./sandbox.js";
import { startFakeDaytona, startFakeE2B, type FakeDaytona, type FakeE2B } from "./testing.js";

describe.each(["daytona", "e2b"] as const)("%s adapter dispose()", (service) => {
  let fake: FakeDaytona | FakeE2B;
  let provider: HostedSandboxProvider;
  const deletePattern = service === "daytona" ? /^DELETE \/api\/sandbox\/[^/]+$/ : /^DELETE \/sandboxes\/[^/]+$/;
  const deletions = () => fake.requests.filter((request) => request.method === "DELETE");

  beforeEach(async () => {
    fake = service === "daytona" ? await startFakeDaytona() : await startFakeE2B();
    const backend = service === "daytona"
      ? createDaytonaBackend({ apiKey: fake.apiKey, apiUrl: fake.url })
      : createE2BBackend({ apiKey: fake.apiKey, apiUrl: fake.url, envdUrl: (id) => `${fake.url}/envd/${id}` });
    provider = createHostedSandboxProvider({ backend });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    // The fixture owns local cleanup, including when a red assertion exposes a leaked machine.
    await fake?.close();
  });

  it("retries a failed owned-provider deletion without destroying the workspace again", async () => {
    const sandbox = await createHostedSandbox(provider, { closeProvider: true });
    const id = await provider.sandboxId();
    const destroy = vi.spyOn(provider, "destroyWorkspace");
    fake.inject({ pattern: deletePattern, status: 503 });

    await expect(sandbox.dispose!()).rejects.toMatchObject({ reason: "unavailable", status: 503 });
    expect(fake.sandboxes.has(id)).toBe(true);
    expect(deletions()).toHaveLength(1);
    await expect(provider.createWorkspace()).rejects.toMatchObject({ code: "invalid_workspace" });

    await sandbox.dispose!();
    expect(fake.sandboxes.has(id)).toBe(false);
    expect(deletions()).toHaveLength(2);
    expect(deletions()[1]?.path).toBe(deletions()[0]?.path);
    expect(destroy).toHaveBeenCalledTimes(1);
    const requestsAfterSuccess = fake.requests.length;
    await sandbox.dispose!();
    expect(fake.requests).toHaveLength(requestsAfterSuccess);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("retries deletion through the public builder without access to its private provider", async () => {
    const sandbox = service === "daytona"
      ? await createDaytonaSandbox({ apiKey: fake.apiKey, apiUrl: fake.url })
      : await createE2BSandbox({ apiKey: fake.apiKey, apiUrl: fake.url, envdUrl: (id) => `${fake.url}/envd/${id}` });
    expect(fake.sandboxes.size).toBe(1);
    const id = [...fake.sandboxes.keys()][0]!;
    expect(fake.sandboxes.get(id)?.createBody).toMatchObject(service === "daytona"
      ? { ttlMinutes: 60, autoStopInterval: 30, autoDeleteInterval: 0 }
      : { timeout: 1800 });
    fake.inject({ pattern: deletePattern, status: 503 });

    await expect(sandbox.dispose!()).rejects.toMatchObject({ reason: "unavailable", status: 503 });
    expect(fake.sandboxes.has(id)).toBe(true);
    await sandbox.dispose!();
    expect(fake.sandboxes.has(id)).toBe(false);
    expect(deletions()).toHaveLength(2);
    expect(deletions()[1]?.path).toBe(deletions()[0]?.path);
    await sandbox.dispose!();
    expect(deletions()).toHaveLength(2);
  });

  it("rejects each dispose while deletion keeps failing instead of silently succeeding", async () => {
    const sandbox = await createHostedSandbox(provider, { closeProvider: true });
    const id = await provider.sandboxId();
    const destroy = vi.spyOn(provider, "destroyWorkspace");
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      fake.inject({ pattern: deletePattern, status: 403 });
      await expect(sandbox.dispose!()).rejects.toMatchObject({ reason: "forbidden", status: 403 });
      expect(fake.sandboxes.has(id)).toBe(true);
      expect(deletions()).toHaveLength(attempt);
      expect(deletions().every((request) => request.path === deletions()[0]?.path)).toBe(true);
    }
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("keeps the default caller-owned provider open and destroys its workspace only once", async () => {
    const sandbox = await createHostedSandbox(provider);
    const id = await provider.sandboxId();
    const destroy = vi.spyOn(provider, "destroyWorkspace");
    const close = vi.spyOn(provider, "close");
    await sandbox.dispose!();
    const requestsAfterDispose = fake.requests.length;
    await sandbox.dispose!();
    expect(fake.requests).toHaveLength(requestsAfterDispose);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(fake.sandboxes.has(id)).toBe(true);
    await expect(provider.sandboxId()).resolves.toBe(id);
    expect(deletions()).toHaveLength(0);
    await provider.close();
    expect(fake.sandboxes.has(id)).toBe(false);
  });

  it("still closes an owned provider when workspace destruction rejects", async () => {
    const sandbox = await createHostedSandbox(provider, { closeProvider: true });
    const id = await provider.sandboxId();
    const failure = new Error("workspace destruction failed");
    const destroy = vi.spyOn(provider, "destroyWorkspace").mockRejectedValueOnce(failure);
    await expect(sandbox.dispose!()).rejects.toBe(failure);
    expect(fake.sandboxes.has(id)).toBe(false);
    expect(deletions()).toHaveLength(1);
    await expect(sandbox.dispose!()).resolves.toBeUndefined();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(deletions()).toHaveLength(1);
  });
});
