import { OmegaRuntime, ProviderRegistry } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { expect, it, vi } from "vitest";
import { createDeterministicStudioFixture } from "./fixture.js";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

it("reuses the shutdown promise when an abort listener calls close", async () => {
  const { fixture, store: runs, model: original } = createDeterministicStudioFixture();
  const store = await StudioDevStore.open({ location: ":memory:", runs, runtimeLeaseLiveness: true });
  const expire = vi.spyOn(store.runStore.index.leases!, "expire");
  vi.spyOn(StudioDevStore, "open").mockResolvedValueOnce(store);
  let handle: StudioServerHandle | undefined, nested: Promise<void> | undefined;
  let entered!: () => void, finish!: (answer: string) => void;
  const inModel = new Promise<void>((resolve) => { entered = resolve; });
  const answer = new Promise<string>((resolve) => { finish = resolve; });
  const model = functionModel({ id: original.id, respond: (request) => {
    request.signal?.addEventListener("abort", () => {
      nested = handle!.close();
      void nested.catch(() => undefined);
      finish("interrupted");
    }, { once: true });
    entered();
    return answer;
  } });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  try {
    handle = await startStudioServer({ fixture: { ...fixture, runnerOptions: { ...fixture.runnerOptions, runtime } }, store: runs });
    const client = new StudioClient({ baseUrl: handle.url, token: handle.token });
    await client.run({ input: "work" }, { background: true });
    await inModel;
    const closing = handle.close();
    await Promise.allSettled([closing, nested]);
    expect(expire).toHaveBeenCalledOnce();
    expect(nested).toBe(closing);
  } finally {
    finish("cleanup");
    await handle?.close().catch(() => undefined);
    store.close();
    vi.restoreAllMocks();
  }
});
