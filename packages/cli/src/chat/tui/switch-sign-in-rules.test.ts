import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, expect, it, vi } from "vitest";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { saveGatewayAuth } from "../../gateway-auth-store.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController } from "./types.js";

/** The company's sign-in rules at a switch of provider or model in a running chat. No request leaves the test. */
const roots: string[] = [];
const controllers: ChatTuiController[] = [];
afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllGlobals();
  for (const controller of controllers.splice(0)) await controller.shutdown?.();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const KEY_LINE =
  "The managed settings do not allow the saved OpenAI sign-in, so Omega uses the key in OPENAI_API_KEY, and OpenAI bills each request.";

/** A chat that runs on Groq (or on `args`), with a saved ChatGPT sign-in and an OpenAI key in the environment. */
async function chat(
  auth: Record<string, unknown>,
  args: readonly string[] = ["--backend", "groq"],
  extra: { readonly gateway?: true; readonly keys?: Readonly<Record<string, string>> } = {},
) {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-switch-rules-"));
  roots.push(root);
  const workspaceRoot = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspaceRoot);
  mkdirSync(home);
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const rules = path.join(root, "rules.json");
  writeFileSync(rules, JSON.stringify({ auth }));
  setManagedSettingsSystemPathForTests(rules);
  const sent: string[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (typeof init?.body !== "string") throw new Error(`blocked in this test: ${url.hostname}`);
    sent.push(url.hostname);
    return Response.json({ error: { message: "stub" } }, { status: 400 });
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    OMEGA_HOME: home,
    GROQ_API_KEY: "test-groq",
    OPENAI_API_KEY: "test-openai",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    ...extra.keys,
  } as NodeJS.ProcessEnv;
  await new OmegaConnectStore({ dir: home, env }).setCredential({
    vendor: "openai",
    authMode: "oauth",
    secret: new RedactedSecret("test-sign-in", "test"),
    source: "login",
    meta: { chatgptAccountId: "acct_test" },
  });
  if (extra.gateway === true)
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.test",
        authMode: "device",
        accessToken: "test-gateway",
        user: { id: "user", email: "user@example.test", name: "User" },
        org: { id: "org", name: "Org", plan: "free" },
      },
      env,
    );
  const said: string[] = [];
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
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  });
  /** Where the next message goes. */
  const send = async (text = "hello there") => {
    const before = sent.length;
    controller.submit(text);
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before), { timeout: 20_000 });
    return sent[before];
  };
  /** The company changes its rules while the chat runs. */
  const rule = (next: Record<string, unknown>) =>
    writeFileSync(rules, JSON.stringify({ auth: next }));
  return { controller, said, send, rule };
}

it("a provider the company does not allow is refused, and the chat stays where it was", async () => {
  const { controller, send } = await chat({ allowedProviders: ["groq"] });
  const switched = await controller.switchModel?.("openai", "gpt-6-luna");
  expect(switched).toMatchObject({ ok: false });
  expect(switched).toHaveProperty("reason", expect.stringContaining('Provider "openai"'));
  const setUp = await controller.completeOnboarding?.("openai");
  expect(setUp).toMatchObject({ ok: false });
  expect(setUp).toHaveProperty("reason", expect.stringContaining('Provider "openai"'));
  expect(await send()).toBe("api.groq.com");
}, 60_000);

it("a forbidden sign-in makes room for the allowed key, and the chat says so", async () => {
  const { controller, said, send } = await chat({ allowedLoginMethods: ["api-key"] });
  expect(await controller.switchModel?.("openai", "gpt-6-luna")).toMatchObject({ ok: true });
  expect(said.filter((line) => line === KEY_LINE)).toHaveLength(1);
  expect(await send()).toBe("api.openai.com");
  // Another model of the same provider: said already.
  expect(await controller.switchModel?.("openai", "gpt-6.2-sol")).toMatchObject({ ok: true });
  expect(said.filter((line) => line === KEY_LINE)).toHaveLength(1);
}, 60_000);

it("a sign-in forbidden while the chat runs on it gives way to the key, and the chat says so once", async () => {
  const { controller, said, send, rule } = await chat({});
  expect(await controller.switchModel?.("openai", "gpt-6-luna")).toMatchObject({ ok: true });
  expect(await send()).toBe("chatgpt.com");
  rule({ allowedLoginMethods: ["api-key"] });
  expect(said).not.toContain(KEY_LINE);
  expect(await controller.switchModel?.("openai", "gpt-6.2-sol")).toMatchObject({ ok: true });
  expect(said.filter((line) => line === KEY_LINE)).toHaveLength(1);
  expect(await send()).toBe("api.openai.com");
  expect(await controller.switchModel?.("openai", "gpt-6-luna")).toMatchObject({ ok: true });
  expect(said.filter((line) => line === KEY_LINE)).toHaveLength(1);
}, 60_000);

it("without a rule, and with one that allows it, the sign-in answers as before", async () => {
  for (const auth of [{}, { allowedLoginMethods: ["api-key", "oauth-browser"] }]) {
    const { controller, said, send } = await chat(auth);
    expect(await controller.switchModel?.("openai", "gpt-6-luna")).toMatchObject({ ok: true });
    expect(said).not.toContain(KEY_LINE);
    expect(await send()).toBe("chatgpt.com");
  }
}, 60_000);

it("a saved gateway login answers and changes models only where the company allows the gateway", async () => {
  const { controller, rule } = await chat({ allowedProviders: ["future-agi"] }, [], {
    gateway: true,
  });
  expect(await controller.switchModel?.("gateway", "gpt-4o-mini")).toMatchObject({ ok: true });
  rule({ allowedProviders: ["openai"] });
  const switched = await controller.switchModel?.("gateway", "gpt-4o");
  expect(switched).toMatchObject({ ok: false });
  expect(switched).toHaveProperty("reason", expect.stringContaining('Provider "gateway"'));
  const other = await chat({ allowedProviders: ["openai"] }, [], { gateway: true });
  expect(await other.send()).toBe("chatgpt.com");
}, 60_000);

it("the automatic choice of a model takes only what the company allows", async () => {
  const keys = { GEMINI_API_KEY: "test-gemini" };
  const auto = ["--model", "auto"];
  // An ordinary question goes to Google here; a short one would stay with the provider in use.
  const ordinary = "please write a short note about the change we made to the parser yesterday";
  const free = await chat({}, auto, { keys });
  expect(await free.send(ordinary)).toBe("generativelanguage.googleapis.com");
  const held = await chat({ allowedProviders: ["openai"] }, auto, { keys });
  expect(await held.send(ordinary)).toBe("chatgpt.com");
  expect(held.said.join("\n")).not.toContain("(kept "); // chosen among the allowed ones, not refused afterwards
}, 60_000);

it("the automatic choice takes the permitted key of a provider whose sign-in is forbidden while the chat runs", async () => {
  const running = await chat({ allowedLoginMethods: ["api-key", "oauth-browser"] }, [
    "--model",
    "auto",
  ]);
  expect(await running.send("thanks")).toBe("chatgpt.com");
  running.rule({ allowedLoginMethods: ["api-key"] });
  expect(await running.send("thanks")).toBe("api.openai.com");
}, 60_000);

it("the automatic choice leaves a provider that the company takes off its list while the chat runs", async () => {
  const keys = { GEMINI_API_KEY: "test-gemini" };
  const running = await chat({ allowedProviders: ["openai", "google"] }, ["--model", "auto"], {
    keys,
  });
  expect(await running.send("thanks")).toBe("chatgpt.com");
  running.rule({ allowedProviders: ["google"] });
  expect(await running.send("thanks")).toBe("generativelanguage.googleapis.com");
}, 60_000);
