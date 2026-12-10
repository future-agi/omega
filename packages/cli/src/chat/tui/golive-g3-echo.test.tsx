import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { ChatApp } from "./App.js";
import { createLiveTuiController } from "./live-controller.js";
import { resolveTypedModelTarget } from "./model-query.js";
import { resolveTuiProviderRebind } from "./provider-rebind.js";
import { pickQuickStartModelOption } from "./onboarding-completion.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createGitTestWorkspace, registerSettleCleanup, runSettleCleanups } from "./settle-fixture.test-helper.js";
import type { TuiModelOption, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(async () => { cleanup(); await runSettleCleanups(); vi.unstubAllGlobals(); });
const STATUS: TuiStatus = { model: "echo", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
const echoOption: TuiModelOption = { vendor: "echo", label: "echo", defaultModel: "echo", configured: true, via: "local" };

async function fixture() {
  const root = await createGitTestWorkspace("omega-g3-echo-");
  const home = await mkdtemp(path.join(tmpdir(), "omega-g3-echo-home-"));
  const fetchStub = vi.fn(async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "http://127.0.0.1:11434/api/tags") {
      return new Response(JSON.stringify({ models: [{ name: "fixture-local" }] }), { status: 200 });
    }
    throw new Error("Unexpected fixture network request");
  });
  vi.stubGlobal("fetch", fetchStub);
  const store = new InMemoryDurableRunStore();
  const controller = createLiveTuiController({
    io: { env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: path.join(home, "brain"), OLLAMA_HOST: "http://127.0.0.1:11434", OMEGA_MODELS_DEV_REFRESH: "0", OMEGA_NO_UPDATE_CHECK: "1" }, memory: new InMemoryMemoryStore(), sessionStore: store, workspace: root, fetch: fetchStub as typeof fetch },
    args: ["--backend", "echo", "--model", "echo", "--no-society-auto", "--max-retries", "0"], workspaceRoot: root,
  });
  registerSettleCleanup(async () => { await controller.shutdown?.(); await rm(root, { recursive: true, force: true }); await rm(home, { recursive: true, force: true }); });
  return { controller, store, fetchStub };
}

function type(stdin: { write(data: string): void }, text: string): void { for (const c of text) stdin.write(c); }

describe("G3 CT-14 offline echo switching", () => {
  it("CT-14: the typed echo backend resolves without a credential catalog", () => {
    expect(resolveTypedModelTarget("echo", [])).toEqual({ kind: "switch", vendor: "echo" });
  });
  it("CT-14: the resolver binds echo without reading credentials or custom providers", async () => {
    const resolveBackend = vi.fn(); const resolveCustomBackend = vi.fn(async () => ({ ok: false as const, reason: "not a custom backend" }));
    const fetch = vi.fn();
    await expect(resolveTuiProviderRebind({ vendor: "echo", model: "echo", env: {}, resolveBackend, resolveCustomBackend, fetch })).resolves.toMatchObject({ ok: true, rebind: { vendor: "echo", model: "echo", providerId: "echo" } });
    expect(resolveBackend).not.toHaveBeenCalled(); expect(resolveCustomBackend).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it("CT-14: availability of echo does not pretend a real quick-start model is connected", () => {
    expect(pickQuickStartModelOption([echoOption])).toBeUndefined();
  });
  it("CT-14: picker and typed command round trip from local model to echo without losing the session", async () => {
    const { controller, store } = await fixture();
    const options: TuiModelOption[][] = [];
    const status: Partial<TuiStatus>[] = [];
    const originalStart = controller.start.bind(controller);
    let resolveReady!: () => void; let rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    controller.start = (handlers) => {
      const started = Promise.resolve().then(() => originalStart({ ...handlers, onStatus: (next) => { status.push(next); handlers.onStatus(next); }, onModelOptions: (next) => { options.push([...next]); handlers.onModelOptions(next); } }));
      void started.then(resolveReady, rejectReady);
      return started;
    };
    const ui = render(<ChatApp controller={controller} initialStatus={STATUS} columns={80} detectReusableLogins={() => []} />);
    await ready;
    await vi.waitFor(() => expect(options.length).toBeGreaterThan(0), { timeout: 20_000 });
    expect(options.at(-1)).toContainEqual(expect.objectContaining({ vendor: "echo", configured: true }));
    const sessions = async () => (await store.list()).filter(record => typeof record.metadata?.chatSessionId === "string").map(record => record.metadata!.chatSessionId);
    const before = await sessions();
    expect(before).toHaveLength(1);
    await expect(controller.switchModel?.("ollama", "fixture-local")).resolves.toMatchObject({ ok: true, vendor: "ollama" });
    type(ui.stdin, "/model echo"); ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.frames.join("\n")).toContain("model → echo"), { timeout: 10_000 });
    expect(ui.frames.join("\n")).not.toContain("isn't a known model");
    type(ui.stdin, "hello"); ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.frames.join("\n")).toContain("Echo:"), { timeout: 20_000 });
    await vi.waitFor(() => expect(status.some(frame => frame.settledTurn === true)).toBe(true), { timeout: 10_000 });
    await expect(controller.switchModel?.("ollama", "fixture-local")).resolves.toMatchObject({ ok: true, vendor: "ollama" });
    await expect(controller.switchModel?.("echo")).resolves.toMatchObject({ ok: true, vendor: "echo", providerId: "echo" });
    expect(await sessions()).toEqual(before);
  }, 45_000);
});
