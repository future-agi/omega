/**
 * A chat keeps to the sign-in the person chose, also when a provider comes back, and says so when it needs
 * another choice.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { OmegaProviderStore } from "../../providers/provider-store.js";
import { createLiveTuiController } from "./live-controller.js";

const made = (name: string): string => ["sk", "made", "up", name, "0123456789abcdef"].join("-");
const SIGN_IN = made("sign-in");
const FIRST = made("first");
const SECOND = made("second");
const FROM_ENV = made("environment");
const OTHER_VENDOR = made("openai");

type Vendor = "anthropic" | "openai";
let home: string;
let env: NodeJS.ProcessEnv;
let running: ReturnType<typeof createLiveTuiController> | undefined;
/** `vendor key` of every model request, in order. */
let sent: string[];
let down: boolean;
/** Runs while a request of this vendor is open, once. */
let during: { readonly vendor: Vendor; readonly act: () => Promise<unknown> } | undefined;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-chosen-sign-in-"));
  env = {
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  sent = [];
  down = false;
  during = undefined;
  vi.stubGlobal("fetch", vendors);
});

afterEach(async () => {
  await running?.stop?.();
  running = undefined;
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const events = (list: ReadonlyArray<Record<string, unknown>>): Response =>
  new Response(
    list
      .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

/** Both vendors: each request is recorded, and refused for its quota while `down`. */
const vendors = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!/\/(?:responses|chat\/completions|messages)(?:\?|$)/u.test(url)) return Response.json({});
  const vendor: Vendor = url.includes("/messages") ? "anthropic" : "openai";
  const headers = new Headers(init?.headers);
  const key = headers.get("x-api-key") ?? headers.get("authorization")?.replace("Bearer ", "");
  sent.push(`${vendor} ${key}`);
  if (during?.vendor === vendor) {
    const { act } = during;
    during = undefined;
    await act();
  }
  if (down) {
    const error = {
      type: "insufficient_quota",
      code: "insufficient_quota",
      message: "You exceeded your current quota",
    };
    return Response.json({ error }, { status: 429 });
  }
  if (vendor === "openai") {
    const output = [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer." }] },
    ];
    return events([
      { type: "response.output_text.delta", delta: "answer." },
      { type: "response.completed", response: { id: "r", status: "completed", output } },
    ]);
  }
  return events([
    {
      type: "message_start",
      message: { id: "m", role: "assistant", content: [], usage: { input_tokens: 1 } },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer." } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]);
}) as typeof fetch;

const store = () => new OmegaConnectStore({ env });
const signIn = () =>
  store().setCredential({
    vendor: "anthropic",
    authMode: "oauth",
    secret: new RedactedSecret(SIGN_IN),
    refreshToken: new RedactedSecret(made("refresh")),
    source: "login",
    expiresAt: Date.now() + 3_600_000,
  } as never);
const saveKey = (vendor: Vendor, key: string) =>
  store().setCredential({
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret(key),
    source: "manual",
  });

async function chat() {
  let said = "";
  let busy = true;
  const workspaceRoot = path.join(home, "project");
  mkdirSync(workspaceRoot);
  const controller = createLiveTuiController({
    args: [
      ...["--backend", "anthropic", "--no-society-auto"],
      ...["--allow-metered-failover", "--max-retries", "2"],
    ],
    workspaceRoot,
    io: { env },
  });
  running = controller;
  await controller.start({
    onMessage: (message) => (said += `\n${message.role}: ${message.text}`),
    onStreamDelta: (text) => (said += text),
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => {
      busy = status.busy ?? busy;
    },
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  });
  /** Sends a message: the requests it made and what the chat said until it was idle again. */
  const ask = async (text: string) => {
    const [from, at] = [said.length, sent.length];
    controller.submit(text);
    await vi.waitFor(
      () => {
        expect(said.slice(from)).toMatch(/answer\.|\[TUI-/u);
        expect(busy).toBe(false);
      },
      { timeout: 40_000 },
    );
    return { sent: [...new Set(sent.slice(at))], said: said.slice(from) };
  };
  const choose = (vendor: Vendor) =>
    vi.waitFor(
      async () => expect(await controller.switchModel!(vendor)).toMatchObject({ ok: true }),
      { timeout: 20_000 },
    );
  return { controller, ask, choose };
}

/** One message while both vendors are down. */
async function bothDown(ask: Awaited<ReturnType<typeof chat>>["ask"], key: string) {
  down = true;
  const tried = await ask("one");
  down = false;
  expect(tried.sent).toEqual([`anthropic ${key}`, `openai ${OTHER_VENDOR}`]);
}

describe("a chat keeps the chosen sign-in", () => {
  beforeEach(async () => {
    env.ANTHROPIC_API_KEY = FROM_ENV;
    await signIn();
    await saveKey("openai", OTHER_VENDOR);
  });

  it.each(["in this chat", "in another window"])(
    "%s: the person makes the next choice",
    async (where) => {
      const { controller, ask, choose } = await chat();
      await bothDown(ask, SIGN_IN);
      await store().clearCredential("anthropic");
      if (where === "in this chat") {
        const after = await controller.invalidateCredentials!(["anthropic"]);
        expect(after).toMatchObject({ invalidatedActive: true });
        expect(after.note).toContain("ANTHROPIC_API_KEY is still set");
      }
      const next = await ask("two");
      expect(next.sent).toEqual([]);
      expect(next.said).toContain("ANTHROPIC_API_KEY is still set");
      await choose("anthropic");
      expect((await ask("three")).sent).toEqual([`anthropic ${FROM_ENV}`]);
    },
    120_000,
  );

  it("stays on its sign-in when another provider changes", async () => {
    env.OPENAI_API_KEY = OTHER_VENDOR;
    const { controller, ask } = await chat();
    await bothDown(ask, SIGN_IN);
    await store().clearCredential("openai");
    const after = await controller.invalidateCredentials!(["openai"]);
    expect(after.invalidatedActive).toBe(false);
    expect(after.note).not.toContain("This chat still uses");
    expect((await ask("two")).sent).toEqual([`anthropic ${SIGN_IN}`]);
  }, 120_000);

  it.each<Vendor>(["anthropic", "openai"])(
    "with a request to %s open: the person makes the next choice",
    async (vendor) => {
      const { controller, ask } = await chat();
      const signOut = async () => {
        await store().clearCredential("anthropic");
        await controller.invalidateCredentials!(["anthropic"]);
      };
      down = true;
      during = { vendor, act: signOut };
      const first = await ask("one");
      expect(during).toBeUndefined();
      down = false;
      expect(first.sent).toEqual(
        vendor === "anthropic"
          ? [`anthropic ${SIGN_IN}`]
          : [`anthropic ${SIGN_IN}`, `openai ${OTHER_VENDOR}`],
      );
      expect((await ask("two")).sent).toEqual([]);
    },
    120_000,
  );

  it("with a later request open: the person makes the next choice", async () => {
    const { controller, ask } = await chat();
    await bothDown(ask, SIGN_IN);
    down = true;
    during = {
      vendor: "anthropic",
      act: async () => {
        await store().clearCredential("anthropic");
        await controller.invalidateCredentials!(["anthropic"]);
      },
    };
    expect((await ask("two")).sent).toEqual([`anthropic ${SIGN_IN}`]);
    down = false;
    expect((await ask("three")).sent).toEqual([]);
  }, 120_000);
});

describe("the chosen sign-in on other ways", () => {
  it("after /model there and back: the person makes the next choice", async () => {
    env.ANTHROPIC_API_KEY = FROM_ENV;
    await signIn();
    await saveKey("openai", OTHER_VENDOR);
    const { controller, ask, choose } = await chat();
    expect((await ask("one")).sent).toEqual([`anthropic ${SIGN_IN}`]);
    await choose("openai");
    expect((await ask("two")).sent).toEqual([`openai ${OTHER_VENDOR}`]);
    await choose("anthropic");
    await store().clearCredential("anthropic");
    await controller.invalidateCredentials!(["anthropic"]);
    expect((await ask("three")).sent).toEqual([]);
  }, 120_000);

  it("two accounts: the chat names the one it uses", async () => {
    const accounts = new OmegaProviderStore({ env });
    const add = (label: string, key: string) =>
      accounts.addAccount({
        providerId: "anthropic",
        label,
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret(key) },
      });
    const first = await add("first", FIRST);
    await add("second", SECOND);
    await saveKey("openai", OTHER_VENDOR);
    const { ask } = await chat();
    expect((await ask("zero")).sent).toEqual([`anthropic ${FIRST}`]);
    down = true;
    expect((await ask("one")).sent).toContain(`openai ${OTHER_VENDOR}`);
    down = false;
    await accounts.removeAccount(first.id);
    const next = await ask("two");
    expect(next.sent).toEqual([`anthropic ${SECOND}`]);
    expect(next.said).toContain('This chat now uses your saved anthropic account "second".');
  }, 120_000);

  it("two kinds of account: the person makes the next choice", async () => {
    const accounts = new OmegaProviderStore({ env });
    await accounts.addAccount({
      providerId: "anthropic",
      label: "plan",
      authMethod: "oauth",
      material: {
        kind: "oauth",
        access: new RedactedSecret(SIGN_IN),
        expiresAt: Date.now() + 3_600_000,
      },
    } as never);
    const paid = await accounts.addAccount({
      providerId: "anthropic",
      label: "paid",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(SECOND) },
    });
    await saveKey("openai", OTHER_VENDOR);
    const { ask } = await chat();
    await bothDown(ask, SIGN_IN);
    await accounts.setDefault("anthropic", paid.id);
    const next = await ask("two");
    expect(next.sent).toEqual([]);
    expect(next.said).toContain("bills each request");
  }, 120_000);
});
