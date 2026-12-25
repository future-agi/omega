import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController } from "./types.js";

/** Company rules that are written while a chat runs. No request leaves the test. */
const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllGlobals();
  for (const controller of controllers.splice(0)) await controller.shutdown?.();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const NOT_SENT =
  "Nothing was sent. Choose a permitted model with /model, or ask your administrator.";

async function chat(
  args: readonly string[] = ["--backend", "groq", "--model", "llama-3.3-70b-versatile"],
  atStart?: object,
) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-rules-running-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspaceRoot);
  mkdirSync(home);
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const file = path.join(root, "managed-settings.json");
  setManagedSettingsSystemPathForTests(file);
  if (atStart !== undefined) writeFileSync(file, JSON.stringify(atStart));
  const sent: string[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (typeof init?.body !== "string") throw new Error(`blocked in this test: ${url.hostname}`);
    sent.push(url.hostname);
    return Response.json({ error: { message: "stub" } }, { status: 400 });
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  const claude = path.join(root, "claude"); // a stand-in for the program: no message is sent to it here
  writeFileSync(claude, "#!/bin/sh\nexit 1\n");
  chmodSync(claude, 0o755);
  const env = {
    PATH: `${root}${path.delimiter}${process.env.PATH}`,
    HOME: root,
    OMEGA_HOME: home,
    GROQ_API_KEY: "test-groq",
    MISTRAL_API_KEY: "test-mistral",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  } as NodeJS.ProcessEnv;
  const said: string[] = [];
  let busy = false;
  const controller = createLiveTuiController({
    args: [...args, "--no-society-auto", "--lean"],
    workspaceRoot,
    io: { memory: new InMemoryMemoryStore(), workspace: workspaceRoot, fetch: fetchStub, env },
  });
  controllers.push(controller);
  await controller.start({
    onMessage: (message) => void said.push(message.text),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => {
      busy = status.busy ?? busy;
    },
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  });
  /** Sends a message, waits for the end of its turn and tells where it went and what the chat said about it. */
  const send = async () => {
    await vi.waitFor(() => expect(busy).toBe(false), { timeout: 20_000 });
    const [before, lines] = [sent.length, said.length];
    controller.submit("hello there");
    await vi.waitFor(() => expect(said.slice(lines).join("\n")).toContain("TUI-TURN-001"), {
      timeout: 20_000,
    });
    await vi.waitFor(() => expect(busy).toBe(false), { timeout: 20_000 });
    return { to: [...new Set(sent.slice(before))], said: said.slice(lines).join("\n") };
  };
  const rules = (settings: unknown) =>
    writeFileSync(file, typeof settings === "string" ? settings : JSON.stringify(settings));
  return { controller, send, rules, lift: () => rmSync(file) };
}

it("a rule against the model in use stops the next message, and its end lets the chat go on", async () => {
  const { controller, send, rules, lift } = await chat();
  expect((await send()).to).toEqual(["api.groq.com"]);
  expect(controller.modelRuleRefusal!()).toBeUndefined();
  rules({ models: { denylist: ["llama-*"] } });
  const words = `Blocked by managed settings: Model "llama-3.3-70b-versatile" is blocked by managed policy (models.denylist). ${NOT_SENT}`;
  expect(controller.modelRuleRefusal!()).toBe(words);
  // Also a message that no message box holds back: one that waited, or a scheduled one.
  const stopped = await send();
  expect(stopped.to).toEqual([]);
  expect(stopped.said).toContain(words);
  rules({ models: { denylist: ["mistral-*"] } });
  expect((await send()).to).toEqual(["api.groq.com"]);
  lift();
  expect((await send()).to).toEqual(["api.groq.com"]);
}, 90_000);

it("a list of providers without the one in use stops it, and /model leads to an allowed one", async () => {
  const { controller, send, rules } = await chat();
  rules({ auth: { allowedProviders: ["mistral"] } });
  expect((await send()).to).toEqual([]);
  expect(controller.modelRuleRefusal!()).toContain('Provider "groq" is not permitted');
  expect(await controller.switchModel?.("mistral", "mistral-large-latest")).toMatchObject({
    ok: true,
  });
  expect(controller.modelRuleRefusal!()).toBeUndefined();
  expect((await send()).to).toEqual(["api.mistral.ai"]);
  rules({ auth: { allowedProviders: ["groq"] } }); // and the one chosen in the chat is asked about as well
  expect(controller.modelRuleRefusal!()).toContain('Provider "mistral" is not permitted');
  expect((await send()).to).toEqual([]);
}, 90_000);

it("a file that cannot be read any more leaves the rules read before in force, and the chat says so", async () => {
  const { controller, send, rules } = await chat(undefined, {
    models: { denylist: ["mistral-*"] },
  });
  rules("{ not json");
  const first = await send();
  expect(first.to).toEqual(["api.groq.com"]);
  expect(first.said).toContain(
    "The rules this chat read before stay in force until the file can be read.",
  );
  expect((await send()).said).not.toContain("stay in force");
  rules({ models: { denylist: ["llama-*"] } });
  expect((await send()).to).toEqual([]);
  rules("{ not json");
  expect(controller.modelRuleRefusal!()).toContain("models.denylist");
  expect((await send()).to).toEqual([]);
}, 90_000);

it("the subscription of Claude Code is asked about as well, by its sign-in and its model", async () => {
  const { controller, rules } = await chat();
  expect(await controller.switchModel?.("claude-code", "sonnet")).toMatchObject({ ok: true });
  expect(controller.modelRuleRefusal!()).toBeUndefined();
  rules({ auth: { allowedLoginMethods: ["oauth-browser"], allowedProviders: ["anthropic"] } });
  expect(controller.modelRuleRefusal!()).toBeUndefined();
  rules({ auth: { allowedLoginMethods: ["api-key"] } });
  expect(controller.modelRuleRefusal!()).toContain('Login method "oauth-browser" is not allowed');
  rules({ auth: { allowedProviders: ["groq"] } });
  expect(controller.modelRuleRefusal!()).toContain('Provider "anthropic" is not permitted');
  rules({ models: { denylist: ["claude-sonnet-*"] } });
  expect(controller.modelRuleRefusal!()).toContain("models.denylist");
}, 60_000);

it("a file that was written anew with rules that allow the model changes nothing", async () => {
  const { controller, send, rules } = await chat();
  for (const settings of [
    {},
    { models: { allowlist: ["groq/*"] } },
    { models: { allowlist: ["llama-3.3-70b-versatile"] }, auth: { allowedProviders: ["groq"] } },
    { auth: { allowedLoginMethods: ["api-key"] }, modes: { allowedModes: ["plan"] } },
  ]) {
    rules(settings);
    expect(controller.modelRuleRefusal!(), JSON.stringify(settings)).toBeUndefined();
  }
  expect((await send()).to).toEqual(["api.groq.com"]);
}, 60_000);

it("a refused message is no failed answer for the automatic choice of a model", async () => {
  const { send, rules, lift } = await chat(["--model", "auto"]);
  rules({ auth: { allowedProviders: ["cohere"] } });
  const stopped = await send();
  expect(stopped.to).toEqual([]);
  expect(stopped.said).toContain("is not permitted");
  expect(stopped.said).not.toMatch(/the next turn (?:will try|stays on)/u);
  lift();
  const failed = await send(); // the stub answers with 400
  expect(failed.to).toHaveLength(1);
  expect(failed.said).toMatch(/the next turn (?:will try|stays on)/u);
}, 90_000);
