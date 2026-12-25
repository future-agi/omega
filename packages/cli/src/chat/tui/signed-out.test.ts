import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelRequest, ModelStreamEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeProviderCredential, saveProviderCredential } from "../../auth/keyring.js";
import { resolveConnectBackend } from "../../connect/backend.js";
import { providerCredential, type ProviderCredential } from "../../connect/provider-credential.js";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectVendor } from "../../connect/store.js";
import { VENDOR_PROFILES } from "../../connect/vendor-metadata.js";
import { OmegaProviderStore } from "../../providers/provider-store.js";
import { createProfile, setActiveProfile } from "../profiles.js";
import { createLiveTuiController } from "./live-controller.js";
import {
  chooseWhatIsLeftLine,
  SignedOutError,
  SignedOutGate,
  takesItsPlace,
} from "./signed-out.js";
import { formatTuiTurnFailure } from "./turn-failure-disposition.js";

const KEY = ["sk", "test", "saved", "aaaa1111"].join("-");
const OTHER = ["sk", "test", "other", "bbbb2222"].join("-");
const FROM_ENV = ["sk", "test", "fromenv", "cccc3333"].join("-");
const RENEWED = ["sk", "test", "renewed", "dddd4444"].join("-");
const request = { messages: [], tools: [], modalities: ["text"] } as unknown as ModelRequest;

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-signed-out-"));
  env = {
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function saveKey(vendor: ConnectVendor, key: string): Promise<void> {
  await new OmegaConnectStore({ env }).setCredential({
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret(key),
    source: "manual",
  });
}

function credential(source: ProviderCredential["source"], held: () => Promise<boolean>) {
  return { vendor: "openai", source, held };
}

describe("SignedOutGate", () => {
  it("does not send a request whose saved key is gone, and says how to sign in again", async () => {
    let held = true;
    const removed = vi.fn();
    const gate = new SignedOutGate(removed);
    const send = vi.fn(async () => ({ content: "ok" }) as never);
    const saved = credential("store", async () => held);
    await gate.generate(saved, request, send);
    held = false;
    await expect(gate.generate(saved, request, send)).rejects.toThrow("/login openai");
    await expect(gate.generate(saved, request, send)).rejects.toBeInstanceOf(SignedOutError);
    expect(send).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledTimes(1);
  });

  it("never stops a key from the environment, or a provider with no recorded key", async () => {
    const gate = new SignedOutGate();
    const send = vi.fn(async () => ({ content: "ok" }) as never);
    await gate.generate(
      credential("env", async () => false),
      request,
      send,
    );
    await gate.generate(undefined, request, send);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("goes on while the store cannot be read", async () => {
    const gate = new SignedOutGate();
    const unreadable = credential("store", async () => {
      throw new Error("EACCES");
    });
    await expect(gate.allows(unreadable)).resolves.toBe(true);
  });

  it("stops only the running answer of the removed key", async () => {
    let held = true;
    const gate = new SignedOutGate();
    async function* answer(sent: ModelRequest): AsyncIterable<ModelStreamEvent> {
      yield { kind: "model.text.delta", metadata: { text: "first " } } as never;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 200);
        sent.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        });
      });
      yield { kind: "model.text.delta", metadata: { text: "second" } } as never;
    }
    const read = async (saved: ProviderCredential, seen: unknown[]) => {
      for await (const event of gate.stream(saved, request, answer)) seen.push(event);
    };
    const [mine, others]: [unknown[], unknown[]] = [[], []];
    const stopped = read(
      credential("store", async () => held),
      mine,
    );
    const untouched = read(
      credential("store", async () => true),
      others,
    );
    await vi.waitFor(() => expect(mine).toHaveLength(1));
    held = false;
    await gate.recheck();
    await expect(stopped).rejects.toBeInstanceOf(SignedOutError);
    await untouched;
    expect(mine).toHaveLength(1);
    expect(others).toHaveLength(2);
  });

  it("gives the reason a person can act on in the failure card, also behind a wrapped error", () => {
    const card = formatTuiTurnFailure(
      new Error("run failed", { cause: new SignedOutError("openai") }),
    );
    expect(card).toContain("/login openai");
    expect(card).toContain("[TUI-TURN-001]");
  });
});

describe("what the chat says after a sign-out", () => {
  const held = async () => true;
  const signIn = { vendor: "openai", source: "store", authMode: "oauth", held } as const;
  const key = { vendor: "openai", source: "env", authMode: "apiKey", held } as const;

  it("names what is left, how to choose it, and that a key is billed after a sign-in", () => {
    const line = chooseWhatIsLeftLine(signIn, key, "OPENAI_API_KEY");
    expect(line).toContain("OPENAI_API_KEY is still set");
    expect(line).toContain("bills each request");
    expect(line).toContain("/model");
    expect(line).toContain("/login openai");
    const other = chooseWhatIsLeftLine(
      { ...key, source: "store" },
      { ...key, source: "store" },
      undefined,
    );
    expect(other).toContain("Another saved openai key is still there");
    expect(other).not.toContain("bills");
  });

  it("takes a credential for a new one only in the same place", () => {
    const first = { ...key, source: "store", place: "account-1" } as const;
    expect(takesItsPlace(first, { ...first })).toBe(true);
    expect(takesItsPlace(first, { ...first, place: "account-2" })).toBe(false);
    expect(takesItsPlace({ ...signIn, place: "connect" }, { ...first, place: "connect" })).toBe(
      false,
    );
    expect(takesItsPlace(signIn, signIn)).toBe(false);
  });
});

describe("the credential a provider was built with", () => {
  const resolve = async () => {
    const resolved = await resolveConnectBackend({ vendor: "openai", env });
    if (!resolved.ok) throw new Error(resolved.reason);
    return providerCredential(resolved.provider)!;
  };

  it("is gone after a sign-out and after another key took its place", async () => {
    await saveKey("openai", KEY);
    const saved = await resolve();
    expect(saved.source).toBe("store");
    expect(await saved.held()).toBe(true);
    await saveKey("openai", OTHER);
    expect(await saved.held()).toBe(false);
    const second = await resolve();
    await new OmegaConnectStore({ env }).clearCredential("openai");
    expect(await second.held()).toBe(false);
  });

  it("names the environment when the key comes from there", async () => {
    await saveKey("openai", KEY);
    env.OPENAI_API_KEY = FROM_ENV;
    const used = await resolve();
    expect(used.source).toBe("env");
    await new OmegaConnectStore({ env }).clearCredential("openai");
    expect(await used.held()).toBe(true);
  });

  it("belongs to one account of several, and to the key ring", async () => {
    const store = new OmegaProviderStore({ env });
    const add = (label: string, key: string) =>
      store.addAccount({
        providerId: "openai",
        label,
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret(key) },
      });
    const first = await add("first", KEY);
    const second = await add("second", OTHER);
    const used = await resolve();
    await store.removeAccount(second.id);
    expect(await used.held()).toBe(true);
    await store.removeAccount(first.id);
    expect(await used.held()).toBe(false);
    saveProviderCredential(
      { provider: "openai", authMethod: "api_key", accessToken: KEY } as never,
      env,
    );
    const ring = await resolve();
    expect(await ring.held()).toBe(true);
    removeProviderCredential("openai", env);
    expect(await ring.held()).toBe(false);
  });
});

describe("the running chat after a sign-out", () => {
  /**
   * A stand-in for the vendor: records the key of each model request and answers it. A key in
   * `ranOut` is refused, and the sign-in service gives a new one for it, or refuses with "no".
   */
  function vendor(
    slow = false,
    ranOut?: { readonly renews: "yes" | "no" },
    withheld?: string,
  ) {
    const keys: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/oauth/token")) {
        return ranOut?.renews === "yes"
          ? Response.json({ access_token: RENEWED, refresh_token: OTHER, expires_in: 3_600 })
          : Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (!/\/(?:chat\/completions|responses)$/u.test(url)) return new Response("{}");
      const key = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
      keys.push(key);
      if (withheld !== undefined && String(init?.body).includes(`"model":"${withheld}"`)) {
        if (!url.includes("/codex/"))
          return Response.json({ error: { code: "model_not_found" } }, { status: 404 });
        const detail = `The '${withheld}' model is not supported when using Codex with a ChatGPT account.`;
        return Response.json({ detail }, { status: 400 });
      }
      if (ranOut !== undefined && key === KEY) {
        return Response.json({ error: { message: "The token has expired." } }, { status: 401 });
      }
      const words = ["The ", "first ", "words. ", "The ", "last ", "words."];
      const encoder = new TextEncoder();
      if (url.endsWith("/responses")) {
        const text = "a long answer ".repeat(400);
        const output = [
          { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
        ];
        return new Response(
          [
            { type: "response.output_text.delta", delta: text },
            { type: "response.completed", response: { id: "r", status: "completed", output } },
          ]
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      const chunk = (delta: object, finish: string | null) =>
        encoder.encode(
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "llama-3.3-70b-versatile", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
        );
      return new Response(
        new ReadableStream({
          async start(controller) {
            for (const [at, word] of words.entries()) {
              if (slow && at === 3) await new Promise((done) => setTimeout(done, 3_000));
              if (init?.signal?.aborted === true) {
                controller.error(new Error("aborted"));
                return;
              }
              controller.enqueue(chunk({ content: word }, null));
            }
            controller.enqueue(chunk({}, "stop"));
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    return keys;
  }

  async function chat(backend = "groq", model: string | null = "llama-3.3-70b-versatile") {
    const said: string[] = [];
    let streamed = "";
    let busy = true;
    const workspaceRoot = path.join(home, "project");
    mkdirSync(workspaceRoot);
    const controller = createLiveTuiController({
      args: [
        ...["--backend", backend, "--no-society-auto"],
        ...(model === null ? [] : ["--model", model]),
      ],
      workspaceRoot,
      io: { env },
    });
    await controller.start({
      onMessage: (message) => said.push(`${message.role}: ${message.text}`),
      onStreamDelta: (text) => (streamed += text),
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
    const all = () => `${streamed}\n${said.join("\n")}`;
    return { controller, said, all, idle: () => !busy };
  }
  const long = { timeout: 20_000 };
  /** What `/model` does: possible as soon as no answer runs. */
  const choose = (
    controller: ReturnType<typeof createLiveTuiController>,
    name: string,
    model: string,
  ) =>
    vi.waitFor(
      async () => expect(await controller.switchModel!(name, model)).toMatchObject({ ok: true }),
      long,
    );

  it("does not send the removed key again, and goes on at once with a new one", async () => {
    const keys = vendor();
    await saveKey("groq", KEY);
    const { controller, all } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    await new OmegaConnectStore({ env }).clearCredential("groq");
    const after = await controller.invalidateCredentials!(["groq"]);
    expect(after.note).toContain("/login");
    const sent = keys.length;
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("[TUI-TURN-001]"), long);
    expect(all()).toContain("/login");
    expect(keys).toHaveLength(sent);
    await saveKey("groq", OTHER);
    controller.submit("three");
    await vi.waitFor(() => expect(keys.slice(sent)).toContain(OTHER), long);
    expect(keys.slice(sent)).not.toContain(KEY);
    controller.stop();
  }, 60_000);

  it("ends a running answer and keeps the text received so far", async () => {
    const keys = vendor(true);
    await saveKey("groq", KEY);
    const { controller, all } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The first words."), long);
    await new OmegaConnectStore({ env }).clearCredential("groq");
    const after = await controller.invalidateCredentials!(["groq"]);
    expect(after.note).toContain("The running answer stops here");
    await vi.waitFor(() => expect(all()).toContain("[TUI-TURN-001]"), long);
    expect(all()).toContain("The first words.");
    expect(all()).not.toContain("The last words.");
    expect(new Set(keys)).toEqual(new Set([KEY]));
    controller.stop();
  }, 60_000);

  it("keeps the key of the environment and names its variable, never its value", async () => {
    const keys = vendor(true);
    await saveKey("groq", KEY);
    env.GROQ_API_KEY = FROM_ENV;
    const { controller, all } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The first words."), long);
    await new OmegaConnectStore({ env }).clearCredential("groq");
    const after = await controller.invalidateCredentials!(["groq"]);
    expect(after.invalidatedActive).toBe(false);
    expect(after.note).toContain("still uses GROQ_API_KEY");
    expect(after.note).not.toContain(FROM_ENV);
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    expect(new Set(keys)).toEqual(new Set([FROM_ENV]));
    controller.stop();
  }, 60_000);

  it("goes on when another vendor is signed out", async () => {
    vendor(true);
    await saveKey("groq", KEY);
    await saveKey("anthropic", OTHER);
    const { controller, all } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The first words."), long);
    await new OmegaConnectStore({ env }).clearCredential("anthropic");
    expect(await controller.invalidateCredentials!(["anthropic"])).toEqual({
      invalidatedActive: false,
    });
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    controller.stop();
  }, 60_000);

  /** A chat on the first of two accounts, after both were removed with /logout. */
  async function signedOutOfTwo() {
    const keys = vendor();
    const store = new OmegaProviderStore({ env });
    const ids: string[] = [];
    for (const [label, key] of [
      ["one", KEY],
      ["two", FROM_ENV],
    ] as const) {
      const added = await store.addAccount({
        providerId: "groq",
        label,
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret(key) },
      });
      ids.push(added.id);
    }
    const open = await chat();
    open.controller.submit("one");
    await vi.waitFor(() => expect(open.all()).toContain("The last words."), long);
    for (const id of ids) await store.removeAccount(id);
    await open.controller.invalidateCredentials!(["groq"]);
    return { ...open, keys, sent: keys.length };
  }

  it("sends the key saved with /login after both of two accounts were removed", async () => {
    const { controller, keys, sent } = await signedOutOfTwo();
    expect(await controller.loginApiKey!("groq", OTHER)).toMatchObject({ ok: true });
    controller.submit("two");
    await vi.waitFor(() => expect(keys.slice(sent)).toContain(OTHER), long);
    expect(new Set(keys.slice(sent))).toEqual(new Set([OTHER]));
    controller.stop();
  }, 60_000);

  it("does so too when a message was held back before /login", async () => {
    const { controller, all, keys, sent } = await signedOutOfTwo();
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("[TUI-TURN-001]"), long);
    expect(keys).toHaveLength(sent);
    expect(await controller.loginApiKey!("groq", OTHER)).toMatchObject({ ok: true });
    controller.submit("three");
    await vi.waitFor(() => expect(keys.slice(sent)).toContain(OTHER), long);
    expect(new Set(keys.slice(sent))).toEqual(new Set([OTHER]));
    controller.stop();
  }, 60_000);

  it("still asks when another window saved the key, or when /login was not finished", async () => {
    const { controller, all, keys, sent } = await signedOutOfTwo();
    expect(await controller.loginApiKey!("groq", "")).toMatchObject({ ok: false });
    await saveKey("groq", OTHER);
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("Another saved groq key is still there"), long);
    expect(keys).toHaveLength(sent);
    controller.stop();
  }, 60_000);

  it("does not take the key of the base home when the one saved with /login is removed again", async () => {
    const keys = vendor();
    await saveKey("groq", FROM_ENV);
    const profile = new OmegaConnectStore({ dir: homeWith(true) });
    const save = (key: string) =>
      profile.setCredential({
        vendor: "groq",
        authMode: "apiKey",
        secret: new RedactedSecret(key),
        source: "manual",
      });
    await save(KEY);
    const { controller, all } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    await profile.clearCredential("groq");
    await controller.invalidateCredentials!(["groq"]);
    expect(await controller.loginApiKey!("groq", OTHER)).toMatchObject({ ok: true });
    await profile.clearCredential("groq");
    const sent = keys.length;
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("[TUI-TURN-001]"), long);
    expect(keys).toHaveLength(sent);
    expect(keys).not.toContain(FROM_ENV);
    controller.stop();
  }, 60_000);

  it("says that nothing was sent after the last saved keys were removed one after the other", async () => {
    const keys = vendor();
    const store = new OmegaProviderStore({ env });
    await saveKey("groq", KEY);
    const second = await store.addAccount({
      providerId: "groq",
      label: "second",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(OTHER) },
    });
    const { controller, all, said } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    await new OmegaConnectStore({ env }).clearCredential("groq");
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("Another saved groq key is still there"), long);
    await store.removeAccount(second.id);
    const sent = keys.length;
    for (const [at, text] of ["three", "four"].entries()) {
      controller.submit(text);
      await vi.waitFor(
        () => expect(said.filter((line) => line.includes("[TUI-TURN-001]"))).toHaveLength(at + 2),
        long,
      );
      const failure = said.filter((line) => line.includes("[TUI-TURN-001]")).at(-1)!;
      expect(failure).toContain("so Omega does not send it. Sign in again with /login groq");
      expect(failure).not.toContain("rejected");
      expect(failure).not.toContain("still there");
    }
    expect(keys).toHaveLength(sent);
    controller.stop();
  }, 60_000);

  it("says that nothing was sent when the only saved key was removed in another window", async () => {
    const keys = vendor();
    await saveKey("groq", KEY);
    const { controller, all, said } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    await new OmegaConnectStore({ env }).clearCredential("groq");
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("[TUI-TURN-001]"), long);
    const failure = said.find((line) => line.includes("[TUI-TURN-001]"))!;
    expect(failure).toContain("so Omega does not send it. Sign in again with /login groq");
    expect(failure).not.toContain("rejected");
    expect(keys).toEqual([KEY]);
    controller.stop();
  }, 60_000);

  it("asks before it takes another account after one was removed in another window", async () => {
    const keys = vendor();
    const store = new OmegaProviderStore({ env });
    const add = (label: string, key: string) =>
      store.addAccount({
        providerId: "groq",
        label,
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret(key) },
      });
    await saveKey("groq", KEY);
    await add("second", OTHER);
    const { controller, all } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    await new OmegaConnectStore({ env }).clearCredential("groq");
    const sent = keys.length;
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("Another saved groq key is still there"), long);
    expect(keys).toHaveLength(sent);
    expect(controller.awaitsModelChoice!()).toBe(true);
    await choose(controller, "groq", "llama-3.3-70b-versatile");
    expect(controller.awaitsModelChoice!()).toBe(false);
    controller.submit("three");
    await vi.waitFor(() => expect(keys.slice(sent)).toContain(OTHER), long);
    expect(keys.slice(sent)).not.toContain(KEY);
    controller.stop();
  }, 60_000);

  it("goes on with the other accounts of a pool after one was removed, as when one runs out", async () => {
    const keys = vendor();
    const store = new OmegaProviderStore({ env });
    const add = (label: string, key: string) =>
      store.addAccount({
        providerId: "groq",
        label,
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret(key) },
      });
    const first = await add("first", KEY);
    await add("second", OTHER);
    const { controller, all } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    await store.removeAccount(first.id);
    const sent = keys.length;
    controller.submit("two");
    await vi.waitFor(() => expect(keys.slice(sent)).toContain(OTHER), long);
    expect(keys.slice(sent)).not.toContain(KEY);
    expect(all().split('This chat now uses your saved groq account "second".')).toHaveLength(2);
    controller.stop();
  }, 60_000);

  it("asks before it takes the key of the environment", async () => {
    const keys = vendor();
    await saveKey("groq", KEY);
    const { controller, all } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    env.GROQ_API_KEY = FROM_ENV;
    await new OmegaConnectStore({ env }).clearCredential("groq");
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("GROQ_API_KEY is still set"), long);
    expect(keys).not.toContain(FROM_ENV);
    await choose(controller, "groq", "llama-3.3-70b-versatile");
    controller.submit("three");
    await vi.waitFor(() => expect(keys).toContain(FROM_ENV), long);
    expect(all()).not.toContain(FROM_ENV);
    controller.stop();
  }, 60_000);

  /** The home of a profile that `omega profiles use` saved, or the only home. */
  function homeWith(profile: boolean): string {
    const base = env.OMEGA_HOME!;
    if (!profile) return base;
    createProfile({ name: "work", env });
    setActiveProfile(env, "work");
    return path.join(base, "profiles", "work");
  }
  const signIn = (store: OmegaConnectStore, left = 3_600_000) =>
    store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret(KEY),
      refreshToken: new RedactedSecret(OTHER),
      source: "login",
      expiresAt: Date.now() + left,
      meta: { chatgptAccountId: "account-1" },
    } as never);

  it.each([false, true])(
    "does not change from a removed sign-in to the key of the environment until the person chooses it (saved profile: %s)",
    async (profile) => {
      const keys = vendor();
      env.OPENAI_API_KEY = FROM_ENV;
      const store = new OmegaConnectStore({ dir: homeWith(profile) });
      await signIn(store);
      const { controller, all, idle } = await chat("openai", "gpt-6.2-sol");
      controller.submit("one");
      await vi.waitFor(() => expect(keys).toContain(KEY), long);
      await vi.waitFor(() => expect(idle()).toBe(true), long);
      await store.clearCredential("openai");
      controller.submit("two");
      await vi.waitFor(() => expect(all()).toContain("OPENAI_API_KEY is still set"), long);
      const after = await controller.invalidateCredentials!(["openai"]);
      expect(after.note).toContain("/login openai");
      expect(after.note).not.toContain("still uses");
      expect(keys).not.toContain(FROM_ENV);
      await choose(controller, "openai", "gpt-6.2-sol");
      controller.submit("three");
      await vi.waitFor(() => expect(keys).toContain(FROM_ENV), long);
      controller.stop();
    },
    60_000,
  );

  it.each([false, true])(
    "asks before it pays with a key saved with /login after a sign-in, and goes on with a new sign-in (saved profile: %s)",
    async (profile) => {
      const keys = vendor();
      const store = new OmegaConnectStore({ dir: homeWith(profile) });
      await signIn(store);
      const { controller, all, idle } = await chat("openai", "gpt-6.2-sol");
      controller.submit("one");
      await vi.waitFor(() => expect(keys).toContain(KEY), long);
      await vi.waitFor(() => expect(idle()).toBe(true), long);
      await store.clearCredential("openai");
      await controller.invalidateCredentials!(["openai"]);
      expect(await controller.loginApiKey!("openai", OTHER)).toMatchObject({ ok: true });
      controller.submit("two");
      await vi.waitFor(() => expect(all()).toContain("openai bills each request with it"), long);
      expect(keys).not.toContain(OTHER);
      await signIn(store);
      const sent = keys.length;
      controller.submit("three");
      await vi.waitFor(() => expect(keys.length).toBeGreaterThan(sent), long);
      expect(keys).not.toContain(OTHER);
      controller.stop();
    },
    60_000,
  );

  it.each([false, true])(
    "goes on with a sign-in that ran out and was renewed (saved profile: %s)",
    async (profile) => {
      const keys = vendor(false, { renews: "yes" });
      env.OPENAI_API_KEY = FROM_ENV;
      await signIn(new OmegaConnectStore({ dir: homeWith(profile) }), -60_000);
      const { controller, idle } = await chat("openai", "gpt-6.2-sol");
      controller.submit("one");
      await vi.waitFor(() => expect(keys).toContain(RENEWED), long);
      await vi.waitFor(() => expect(idle()).toBe(true), long);
      const sent = keys.length;
      controller.submit("two");
      await vi.waitFor(() => expect(keys.length).toBeGreaterThan(sent), long);
      expect(new Set(keys.slice(sent))).toEqual(new Set([RENEWED]));
      expect(keys).not.toContain(FROM_ENV);
      expect(controller.awaitsModelChoice!()).toBe(false);
      controller.stop();
    },
    60_000,
  );

  it.each([false, true])(
    "never sends the key of the environment for a sign-in that ran out and is not renewed (saved profile: %s)",
    async (profile) => {
      const keys = vendor(false, { renews: "no" });
      env.OPENAI_API_KEY = FROM_ENV;
      await signIn(new OmegaConnectStore({ dir: homeWith(profile) }), -60_000);
      const { controller, all } = await chat("openai", "gpt-6.2-sol");
      controller.submit("one");
      await vi.waitFor(() => expect(all()).toContain("[TUI-"), long);
      const said = all().length;
      controller.submit("two");
      await vi.waitFor(() => expect(all().slice(said)).toContain("[TUI-"), long);
      expect(new Set(keys)).toEqual(new Set([KEY]));
      controller.stop();
    },
    60_000,
  );

  it("does not take the key of the base home after the one of the profile was removed", async () => {
    const keys = vendor();
    const store = new OmegaConnectStore({ dir: homeWith(true) });
    const save = (to: OmegaConnectStore, key: string) =>
      to.setCredential({
        vendor: "groq",
        authMode: "apiKey",
        secret: new RedactedSecret(key),
        source: "manual",
      });
    await save(store, KEY);
    const { controller, all } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    await save(new OmegaConnectStore({ dir: env.OMEGA_HOME! }), OTHER);
    await store.clearCredential("groq");
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("[TUI-TURN-001]"), long);
    expect(new Set(keys)).toEqual(new Set([KEY]));
    controller.stop();
  }, 60_000);

  it("asks before it goes from a sign-in to a paid key that became the default in another window", async () => {
    const keys = vendor();
    const store = new OmegaProviderStore({ env });
    await store.addAccount({
      providerId: "openai",
      label: "plan",
      authMethod: "oauth",
      material: {
        kind: "oauth",
        access: new RedactedSecret(KEY),
        expiresAt: Date.now() + 3_600_000,
      },
    } as never);
    const paid = await store.addAccount({
      providerId: "openai",
      label: "paid",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(OTHER) },
    });
    const { controller, all, idle } = await chat("openai", "gpt-6.2-sol");
    controller.submit("one");
    await vi.waitFor(() => expect(keys).toContain(KEY), long);
    await vi.waitFor(() => expect(idle()).toBe(true), long);
    await store.setDefault("openai", paid.id);
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("bills each request"), long);
    expect(keys).not.toContain(OTHER);
    controller.stop();
  }, 60_000);

  it.each(["the start", "/model"])(
    "writes no summary with the key of the environment after the sign-in of %s was removed",
    async (from) => {
      const keys = vendor();
      env.OPENAI_API_KEY = FROM_ENV;
      mkdirSync(env.OMEGA_HOME!, { recursive: true });
      vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME!); // where /compact reads models.json
      writeFileSync(
        path.join(env.OMEGA_HOME!, "models.json"),
        JSON.stringify({ version: 1, compaction: { fastModel: "gpt-6-luna" } }),
      );
      const store = new OmegaConnectStore({ env });
      if (from === "the start") await signIn(store);
      const { controller, all, idle } = await chat("openai", "gpt-6.2-sol");
      if (from === "/model") {
        await signIn(store);
        await choose(controller, "openai", "gpt-6.2-sol");
      }
      const answers = () => all().split("a long answer a long").length;
      for (const text of ["one", "two", "three"]) {
        const before = answers();
        controller.submit(text);
        await vi.waitFor(() => expect(answers()).toBeGreaterThan(before), long);
        await vi.waitFor(() => expect(idle()).toBe(true), long);
      }
      expect(new Set(keys)).toEqual(new Set([KEY]));
      const compact = async () => {
        const said = all().length;
        controller.dispatchSlash!("/compact --keep-recent 1");
        await vi.waitFor(() => expect(all().slice(said)).toContain("/compact tries again"), long);
        return all().slice(said);
      };
      await store.clearCredential("openai");
      expect(await compact()).toContain("Fast model gpt-6-luna was not used");
      controller.submit("four");
      await vi.waitFor(() => expect(all()).toContain("OPENAI_API_KEY is still set"), long);
      expect(await compact()).toContain("Fast model gpt-6-luna was not used");
      expect(new Set(keys)).toEqual(new Set([KEY]));
      controller.stop();
    },
    90_000,
  );

  it("goes on when the same key was removed and saved again", async () => {
    const keys = vendor();
    const store = new OmegaConnectStore({ env });
    const save = () =>
      store.setCredential({
        vendor: "groq",
        authMode: "apiKey",
        secret: new RedactedSecret(KEY),
        source: "manual",
      });
    await save();
    const { controller, all } = await chat();
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("The last words."), long);
    await store.clearCredential("groq");
    await controller.invalidateCredentials!(["another"]);
    await save();
    const sent = keys.length;
    controller.submit("two");
    await vi.waitFor(() => expect(keys.length).toBeGreaterThan(sent), long);
    controller.stop();
  }, 60_000);

  it("stops as well on the model a sign-in goes on with when the default is not enabled", async () => {
    const keys = vendor(false, undefined, "gpt-6-luna");
    env.OPENAI_API_KEY = FROM_ENV;
    const store = new OmegaConnectStore({ env });
    await signIn(store);
    const { controller, all, idle } = await chat("openai", null);
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("a long answer"), long);
    await vi.waitFor(() => expect(idle()).toBe(true), long);
    expect(all()).toContain("using gpt-6.2-sol");
    await store.clearCredential("openai");
    const sent = keys.length;
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("OPENAI_API_KEY is still set"), long);
    expect(keys).toHaveLength(sent);
    expect(keys).not.toContain(FROM_ENV);
    controller.stop();
  }, 60_000);

  it("stops as well on the model a saved key goes on with when the default is refused", async () => {
    const { defaultModel } = VENDOR_PROFILES.openai;
    const keys = vendor(false, undefined, defaultModel);
    await saveKey("openai", KEY);
    const { controller, all, idle } = await chat("openai", null);
    controller.submit("one");
    await vi.waitFor(() => expect(all()).toContain("a long answer"), long);
    await vi.waitFor(() => expect(idle()).toBe(true), long);
    expect(all()).toContain(`${defaultModel} is not available to this`);
    env.OPENAI_API_KEY = FROM_ENV;
    await new OmegaConnectStore({ env }).clearCredential("openai");
    const sent = keys.length;
    controller.submit("two");
    await vi.waitFor(() => expect(all()).toContain("OPENAI_API_KEY is still set"), long);
    expect(keys).toHaveLength(sent);
    expect(keys).not.toContain(FROM_ENV);
    controller.stop();
  }, 60_000);
});
