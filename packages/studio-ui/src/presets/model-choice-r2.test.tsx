// Model choice r2: the shared store must publish a new snapshot on every choose (useSyncExternalStore compares with
// Object.is), and a picker that is not shown must not leave a model to send.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { ActionHost, change } from "./actions.test-helpers.js";

const h = vi.hoisted(() => ({ snapshot: undefined as undefined | (() => unknown), real: false }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  const hooked = (await import("./actions.test-helpers.js")).hookReact(actual);
  return { ...hooked, useSyncExternalStore: ((subscribe: never, snapshot: () => unknown, server: never) => {
    if (h.real) h.snapshot = snapshot;
    return h.real ? actual.useSyncExternalStore(subscribe, snapshot, server) : hooked.useSyncExternalStore(subscribe, snapshot, server);
  }) as typeof actual.useSyncExternalStore };
});

beforeEach(() => {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn(),
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); } } });
  vi.stubGlobal("document", { activeElement: null });
});
afterEach(() => { h.real = false; h.snapshot = undefined; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("the shared model choice", () => {
  it("choosing a model changes the snapshot and re-renders under real React", async () => {
    const { useModelChoice } = await import("./useModelChoice.js");
    h.real = true;
    let choice!: ReturnType<typeof useModelChoice>;
    const Probe = () => { choice = useModelChoice("snapshot-entry"); return null; };
    renderToStaticMarkup(<Probe />);
    const before = h.snapshot!();
    choice.choose("local:a");
    expect(Object.is(h.snapshot!(), before)).toBe(false);
  });

  it("a hidden picker sends no model", async () => {
    const { useModelChoice, useReadModels } = await import("./useModelChoice.js");
    const connection = new StudioConnection("http://127.0.0.1:4190", "local-test-key");
    vi.spyOn(connection.api, "info").mockResolvedValue({
      protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega dev", version: "test" },
      project: { name: "p", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["presets"],
      store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1048576, outputTruncationBytes: 262144 }
    });
    vi.spyOn(connection.api, "send").mockImplementation((async () => ({ models: [{ id: "local:a", provider: "local", displayName: "A", available: true }] })) as never);
    let shown = true;
    let seen: ReturnType<typeof useModelChoice> | undefined;
    const Probe = () => {
      useReadModels("hidden-entry", shown);
      const choice = useModelChoice("hidden-entry");
      seen = choice;
      return <input data-testid="pick" onChange={(event) => choice.choose(event.target.value)} />;
    };
    const host = new ActionHost(() => <ConnectionProvider connection={connection}><Probe /></ConnectionProvider>);
    await host.settle();
    change(host, "pick", "local:a"); await host.settle();
    expect(seen!.body).toEqual({ model: "local:a" });
    shown = false;
    host.render(); await host.settle();
    expect(seen!.body).toEqual({});
    expect(seen!.chosen).toBeUndefined();
    host.unmount();
  });
});
