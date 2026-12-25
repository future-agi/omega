import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

/** A chat on the ChatGPT sign-in that `--model openai/<model>` found. No request leaves the test. */
const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const controller of controllers.splice(0)) await controller.shutdown?.();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

it.each([
  [["--model", "openai/gpt-6-luna"]],
  [["--backend", "openai", "--model=openai/gpt-6-luna"]],
])(
  "%j keeps its model when /login gives the chat a key",
  async (args) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-tui-typed-sign-in-"));
    roots.push(root);
    const workspaceRoot = path.join(root, "ws");
    const home = path.join(root, "home");
    mkdirSync(workspaceRoot);
    mkdirSync(home);
    execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
    const sent: string[] = [];
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (typeof init?.body !== "string") throw new Error(`blocked in this test: ${url.hostname}`);
      sent.push(`${url.hostname} ${(JSON.parse(init.body) as { model: string }).model}`);
      return Response.json({ error: { message: "stub" } }, { status: 400 });
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetchStub);
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      OMEGA_HOME: home,
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
    } as NodeJS.ProcessEnv;
    const save = (authMode: "oauth" | "apiKey") =>
      new OmegaConnectStore({ dir: home, env }).setCredential({
        vendor: "openai",
        authMode,
        secret: new RedactedSecret(authMode, "test"),
        source: "login",
        ...(authMode === "oauth" ? { meta: { chatgptAccountId: "acct_test" } } : {}),
      });
    await save("oauth");
    const controller = createLiveTuiController({
      args: [...args, "--no-society-auto", "--lean"],
      workspaceRoot,
      io: { memory: new InMemoryMemoryStore(), workspace: workspaceRoot, fetch: fetchStub, env },
    });
    controllers.push(controller);
    let shown: Partial<TuiStatus> = {};
    await controller.start({
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (next) => {
        shown = { ...shown, ...next };
      },
      onApproval: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    });
    expect(shown).toMatchObject({ vendor: "openai", model: "gpt-6-luna" });
    await save("apiKey");
    // What the chat does after /login with a key for the provider in use: it keeps the model it shows.
    const switched = await controller.switchModel?.("openai", shown.model);
    expect(switched).toMatchObject({ ok: true, model: "gpt-6-luna" });
    controller.submit("hello there");
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 20_000 });
    expect(sent[0]).toBe("api.openai.com gpt-6-luna");
  },
  60_000,
);
