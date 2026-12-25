/**
 * After a sign-out a running chat does not change to that provider by itself. `/model` still goes there, and without a
 * sign-out nothing changes.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../../chat-command.js";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { keyHomes } from "../key-homes.js";
import { createLiveTuiController } from "./live-controller.js";
import { SignedOutProviders, savedKeyPlaces } from "./signed-out-providers.js";

const made = (name: string): string => ["sk", "made", "up", name, "0123456789abcdef"].join("-");
const SIGN_IN = made("sign-in");
const FIRST = made("first");
const FROM_ENV = made("environment");
const OTHER_VENDOR = made("openai");

type Vendor = "anthropic" | "google" | "openai";
let home: string;
let env: NodeJS.ProcessEnv;
let running: ReturnType<typeof createLiveTuiController> | undefined;
/** `vendor key` of every model request, in order. */
let sent: string[];
let down: ReadonlySet<Vendor>;
/** Runs while a request of this vendor is open, once. */
let during: { readonly vendor: Vendor; readonly act: () => Promise<unknown> } | undefined;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-signed-out-providers-"));
  env = {
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  sent = [];
  down = new Set();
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
  if (!/\/(?:responses|chat\/completions|messages)(?:\?|$)|:(?:streamG|g)enerateContent/u.test(url))
    return Response.json({});
  const vendor: Vendor = url.includes("/messages")
    ? "anthropic"
    : url.includes("googleapis")
      ? "google"
      : "openai";
  const headers = new Headers(init?.headers);
  const key =
    headers.get("x-api-key") ??
    headers.get("x-goog-api-key") ??
    headers.get("authorization")?.replace("Bearer ", "");
  sent.push(`${vendor} ${key}`);
  if (during?.vendor === vendor) {
    const { act } = during;
    during = undefined;
    await act();
  }
  if (down.has(vendor)) {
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

async function chat(...more: string[]) {
  let said = "";
  let busy = true;
  const workspaceRoot = path.join(home, "project");
  mkdirSync(workspaceRoot);
  const controller = createLiveTuiController({
    args: [
      ...(more.includes("--backend") || more.includes("--model") ? [] : ["--backend", "anthropic"]),
      "--no-society-auto",
      ...more,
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

const away = new Set<Vendor>(["openai"]);
const toAnthropic = (lines: readonly string[]) =>
  lines.filter((line) => line.startsWith("anthropic"));

describe("a chat after a sign-out", () => {
  beforeEach(async () => {
    env.ANTHROPIC_API_KEY = FROM_ENV;
    await saveKey("openai", OTHER_VENDOR);
    await signIn();
  });
  const signOut = async (
    controller: Awaited<ReturnType<typeof chat>>["controller"],
    where: string,
  ) => {
    await store().clearCredential("anthropic");
    if (where === "in this chat") await controller.invalidateCredentials!(["anthropic"]);
  };

  describe.each(["in this chat", "in another window"])("%s", (where) => {
    it("stays on its provider, says so once, and /model still works", async () => {
      const { controller, ask, choose } = await chat();
      down = new Set(["anthropic"]);
      expect((await ask("one")).sent).toEqual([`anthropic ${SIGN_IN}`, `openai ${OTHER_VENDOR}`]);
      await signOut(controller, where);
      down = away;
      const next = await ask("two");
      expect(next.sent).toEqual([`openai ${OTHER_VENDOR}`]);
      expect(next.said.split("you signed out of it")).toHaveLength(2);
      expect(next.said).toContain("/model anthropic goes there");
      await choose("anthropic");
      expect((await ask("three")).sent).toEqual([`anthropic ${FROM_ENV}`]);
    }, 120_000);

    it("does the same for a provider it never used", async () => {
      const { controller, ask } = await chat("--backend", "openai");
      await ask("one");
      await signOut(controller, where);
      down = away;
      const next = await ask("two");
      expect(next.sent).toEqual([`openai ${OTHER_VENDOR}`]);
      expect(next.said).toContain("you signed out of it");
    }, 120_000);

    it("does the same with a configured order of providers", async () => {
      env.OMEGA_BENCH_FAILOVER = "anthropic:claude-sonnet-4-5";
      const { controller, ask } = await chat("--backend", "openai");
      await ask("one");
      await signOut(controller, where);
      down = away;
      const next = await ask("two");
      expect(next.sent).toEqual([`openai ${OTHER_VENDOR}`]);
      expect(next.said).toContain("you signed out of it");
    }, 120_000);

    it("a new sign-in ends it", async () => {
      const { controller, ask } = await chat("--backend", "openai");
      await ask("one");
      await signOut(controller, where);
      if (where === "in this chat") {
        env.OMEGA_LOGIN_KEY_CHECK = "0";
        expect(await controller.loginApiKey!("anthropic", FIRST)).toMatchObject({ ok: true });
      } else await saveKey("anthropic", FIRST);
      down = away;
      expect(toAnthropic((await ask("two")).sent)).toHaveLength(1);
    }, 120_000);
  });

  it("a sign-out of everything counts for every provider", async () => {
    const { controller, ask } = await chat("--backend", "openai");
    env.OPENAI_API_KEY = OTHER_VENDOR;
    await ask("one");
    await store().clearCredential("anthropic");
    await controller.invalidateCredentials!(["all", "anthropic"]);
    down = away;
    expect(toAnthropic((await ask("two")).sent)).toEqual([]);
  }, 120_000);
});

describe("after a sign-out of ChatGPT", () => {
  beforeEach(async () => {
    env.OPENAI_API_KEY = FROM_ENV;
    await saveKey("anthropic", FIRST);
    await store().setCredential({
      vendor: "openai-chatgpt",
      authMode: "oauth",
      secret: new RedactedSecret(SIGN_IN),
      refreshToken: new RedactedSecret(made("refresh")),
      source: "login",
      expiresAt: Date.now() + 3_600_000,
    } as never);
  });

  it.each(["in this chat", "in another window"])(
    "%s, an OpenAI key is used only when the person says so",
    async (where) => {
      const { controller, ask, choose } = await chat();
      await ask("one");
      await store().clearCredential("openai-chatgpt");
      if (where === "in this chat") await controller.invalidateCredentials!(["openai-chatgpt"]);
      down = new Set(["anthropic"]);
      const next = await ask("two");
      expect(next.sent).toEqual([`anthropic ${FIRST}`]);
      expect(next.said.split("you signed out of openai-chatgpt")).toHaveLength(2);
      expect(next.said).toContain(
        "/model openai/<id> goes there, /login openai-chatgpt signs in again",
      );
      await choose("openai");
      expect((await ask("three")).sent).toEqual([`openai ${FROM_ENV}`]);
    },
    120_000,
  );

  it("an OpenAI key saved in the chat brings the automatic change back", async () => {
    const { controller, ask } = await chat();
    await ask("one");
    await store().clearCredential("openai-chatgpt");
    await controller.invalidateCredentials!(["openai-chatgpt"]);
    env.OMEGA_LOGIN_KEY_CHECK = "0";
    expect(await controller.loginApiKey!("openai", OTHER_VENDOR)).toMatchObject({ ok: true });
    down = new Set(["anthropic"]);
    expect((await ask("two")).sent.filter((line) => line.startsWith("openai"))).toHaveLength(1);
  }, 120_000);
});

it("a sign-in and a sign-out while the chat runs count too", async () => {
  env.ANTHROPIC_API_KEY = FROM_ENV;
  await saveKey("openai", OTHER_VENDOR);
  const { ask } = await chat("--backend", "openai");
  await saveKey("anthropic", FIRST);
  await ask("one");
  await store().clearCredential("anthropic");
  down = away;
  expect(toAnthropic((await ask("two")).sent)).toEqual([]);
}, 120_000);

describe("a chat without a sign-out", () => {
  it.each([false, true])(
    "changes the provider as before (saved key: %s)",
    async (saved) => {
      env.ANTHROPIC_API_KEY = FROM_ENV;
      await saveKey("openai", OTHER_VENDOR);
      if (saved) await saveKey("anthropic", FIRST);
      const { ask } = await chat("--backend", "openai");
      down = away;
      const next = await ask("one");
      expect(next.sent[0]).toBe(`openai ${OTHER_VENDOR}`);
      expect(toAnthropic(next.sent)).toHaveLength(1);
      expect(next.said).not.toContain("signed out");
    },
    120_000,
  );
});

describe("--model auto", () => {
  /** It goes to Google beside an Anthropic key. A short question would stay with the provider in use. */
  const ORDINARY = "please write a short note about the change we made to the parser yesterday";
  const toGoogle = (lines: readonly string[]) => lines.filter((line) => line.startsWith("google"));
  beforeEach(async () => {
    env.GEMINI_API_KEY = FROM_ENV;
    await saveKey("anthropic", OTHER_VENDOR);
    await saveKey("google", FIRST);
  });

  it.each(["no sign-out", "in this chat", "in another window"])(
    "%s",
    async (where) => {
      const { controller, ask } = await chat("--model", "auto");
      if (where !== "no sign-out") await store().clearCredential("google");
      if (where === "in this chat") await controller.invalidateCredentials!(["google"]);
      const first = await ask(ORDINARY);
      expect(toGoogle(first.sent)).toHaveLength(where === "no sign-out" ? 1 : 0);
      const said = first.said + (await ask("hello")).said;
      expect(said.split("left out: google (you signed out of it")).toHaveLength(
        where === "no sign-out" ? 1 : 2,
      );
    },
    120_000,
  );

  /** A chat without the full screen: what it printed, after `lines` typed or did everything. */
  const lineChat = async (args: readonly string[], lines: () => AsyncGenerator<string>) => {
    const workspace = path.join(home, "line");
    mkdirSync(workspace);
    let out = "";
    await chatCommand(["--no-tui", ...args, "--trust-directory", "trusted"], {
      isTty: false,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env,
      sleep: async () => {},
      stdout: { write: (text: string) => ((out += text), true) } as never,
      stdin: lines() as never,
    });
    return out;
  };
  const HARD = "Refactor the architecture and prove the algorithm step by step\n";

  it.each([false, true])(
    "in the line chat (sign-out: %s)",
    async (signedOut) => {
      const out = await lineChat(["--model", "auto"], async function* () {
        yield HARD;
        expect(toGoogle(sent)).toEqual([]);
        if (signedOut) await store().clearCredential("google");
        yield `${ORDINARY}\n`;
        yield "/exit\n";
      });
      expect(sent.length).toBeGreaterThan(1);
      expect(toGoogle([...new Set(sent)])).toHaveLength(signedOut ? 0 : 1);
      expect(
        out.split("left out: google (you signed out of it; omega login google signs in again)"),
      ).toHaveLength(signedOut ? 2 : 1);
    },
    120_000,
  );

  it.each([false, true])(
    "in a line chat that started on the provider and left it (sign-out: %s)",
    async (signedOut) => {
      await store().clearCredential("anthropic");
      let left = 0;
      await lineChat(["--model", "auto"], async function* () {
        yield "hi\n";
        expect(toGoogle(sent)).toHaveLength(sent.length);
        await saveKey("anthropic", OTHER_VENDOR);
        yield HARD;
        expect(sent.at(-1)).toBe(`anthropic ${OTHER_VENDOR}`);
        if (signedOut) await store().clearCredential("google");
        left = sent.length;
        yield `${ORDINARY}\n`;
        yield "/exit\n";
      });
      expect(sent.length).toBeGreaterThan(left);
      expect(toGoogle([...new Set(sent.slice(left))])).toHaveLength(signedOut ? 0 : 1);
    },
    120_000,
  );

  it.each([false, true])(
    "in a line chat that the person moved off the provider with /model (sign-out: %s)",
    async (signedOut) => {
      let [left, automatic] = [0, 0];
      const out = await lineChat(["--backend", "google"], async function* () {
        yield "one\n";
        expect(toGoogle(sent)).toHaveLength(sent.length);
        if (signedOut) await store().clearCredential("google");
        yield "/model anthropic\n";
        yield "two\n";
        expect(sent.at(-1)).toBe(`anthropic ${OTHER_VENDOR}`);
        yield "/model auto\n";
        left = sent.length;
        yield `${ORDINARY}\n`;
        automatic = sent.length;
        if (signedOut) {
          yield "/model google\n";
          yield "three\n";
          expect(toGoogle(sent.slice(automatic))).not.toEqual([]);
        }
        yield "/exit\n";
      });
      expect(automatic).toBeGreaterThan(left);
      expect(toGoogle([...new Set(sent.slice(left, automatic))])).toHaveLength(signedOut ? 0 : 1);
      expect(out.split("left out: google")).toHaveLength(signedOut ? 2 : 1);
    },
    120_000,
  );
});

describe("SignedOutProviders", () => {
  const held = new Set<string>();
  const made = (...places: ReadonlyArray<(provider: string) => boolean>) =>
    new SignedOutProviders(places.length > 0 ? places : [(provider) => held.has(provider)]);
  beforeEach(() => held.clear());

  it("knows a provider by each of its names, and leaves the one in use alone", () => {
    const providers = made();
    providers.signOut(["future-agi", " Anthropic "]);
    expect([...providers.among(["gateway", "ANTHROPIC", "openai"], "openai")]).toEqual([
      "gateway",
      "anthropic",
    ]);
    expect(providers.among(["anthropic"], "anthropic").size).toBe(0);
  });

  it("takes a sign-out of ChatGPT for OpenAI too, and not the other way round", () => {
    const providers = made();
    held.add("openai-chatgpt");
    providers.look(["openai"]);
    held.clear();
    const both = ["openai", "openai-chatgpt"];
    expect([...providers.among(both, "anthropic")]).toEqual(both);
    expect([...providers.among(both, "openai-chatgpt")]).toEqual(["openai"]);
    providers.signIn("openai");
    providers.signOut(["google"]);
    expect([...providers.among(both, "anthropic")]).toEqual(["openai-chatgpt"]);
    held.add("openai-chatgpt");
    providers.signIn("openai-chatgpt");
    expect(providers.among(both, "anthropic").size).toBe(0);
    held.clear();
    expect([...providers.among(both, "anthropic")]).toEqual(both);
    const other = made();
    other.signOut(["openai"]);
    expect([...other.among(both, "anthropic")]).toEqual(["openai"]);
  });

  it("counts a saved key that is gone, also of the second place, until it is back", () => {
    const second = new Set(["openai"]);
    const providers = made(
      (id) => held.has(id),
      (id) => second.has(id),
    );
    held.add("openai");
    providers.look(["openai", "google"]);
    held.clear();
    expect(providers.has("openai")).toBe(true);
    expect(providers.has("google")).toBe(false);
    held.add("openai");
    expect(providers.has("openai")).toBe(false);
    second.clear();
    expect(providers.has("openai")).toBe(true);
  });

  it("a key file that can not be read is not a sign-out", async () => {
    await saveKey("openai", OTHER_VENDOR);
    const places = savedKeyPlaces(keyHomes(env), env);
    const providers = made(...places);
    providers.look(["openai"]);
    const file = path.join(store().dir, "connect.json");
    const before = readFileSync(file, "utf8");
    writeFileSync(file, "{");
    expect(providers.has("openai")).toBe(false);
    writeFileSync(file, before);
    await store().clearCredential("openai");
    expect(providers.has("openai")).toBe(true);
  });
});
