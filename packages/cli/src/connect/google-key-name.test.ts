import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { markTestFetch } from "@omega/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ENV_KEY_UNSEEN_MS,
  envKeyToAsk,
  launchWithEnvKeyQuestion,
} from "../chat-command/env-key-question.js";
import { chatCommand } from "../chat-command.js";
import { projectChatConfigPath } from "../chat/config.js";
import { savedKeyNotInUseLine } from "../chat/auth-actions.js";
import { buildLineModeAutoModelCandidates } from "../chat/auto-model-selector.js";
import { firstEnvKeyVendor } from "../chat/backend-resolution.js";
import { detectAllProviderOptions } from "../chat/custom-providers.js";
import { pickFailoverProvider, usableUnasked } from "../chat/durable-turn.js";
import { detectProviders, setupRecapModelLine } from "../chat/onboarding-wizard.js";
import { chatProviderCredentialCheck } from "../chat/provider-catalog.js";
import { inspectSetupStoredCredentials } from "../chat/setup-credentials.js";
import { resolveLiveCredentialSnapshot } from "../chat/tui/live-credential-guard.js";
import { personChatChoice, rememberEnvKey, storedChatChoice } from "../chat/unnamed-model.js";
import { foundLoginWelcome } from "../found-logins.js";
import { runDoctorCommand } from "../doctor/doctor-command.js";
import { setupCommand } from "../setup-command.js";
import {
  FAST_SHARED_KEY_ENV,
  inspectFastAuthStatus,
  onlySharedKeySet,
} from "../startup-fast-path.js";
import { authCommand } from "../auth-command.js";
import { saveProviderCredential } from "../auth/keyring.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { resolveConnectBackend } from "./backend.js";
import { refreshModelList } from "./model-list-refresh.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OmegaConnectStore } from "./store.js";
import {
  CONNECT_VENDORS,
  VENDOR_PROFILES,
  vendorEnvApiKey,
  vendorsByEnvKey,
} from "./vendor-metadata.js";

// GOOGLE_API_KEY is Google's own name for a Gemini key and for the keys of its other services. Chat uses it for the google
// provider, after every key that is surely meant for it, and never instead of another provider.
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function place(keys: NodeJS.ProcessEnv): {
  env: NodeJS.ProcessEnv;
  home: string;
  workspace: string;
} {
  const root = mkdtempSync(path.join(tmpdir(), "omega-google-key-"));
  dirs.push(root);
  const home = path.join(root, ".omega");
  const workspace = path.join(root, "work");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(workspace);
  return {
    env: { HOME: root, USERPROFILE: root, OMEGA_HOME: home, OMEGA_TELEMETRY: "0", ...keys },
    home,
    workspace,
  };
}

async function save(home: string, vendor: "google" | "groq"): Promise<void> {
  await new OmegaConnectStore({ dir: home }).setCredential({
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret("saved-key", "test"),
    source: "manual",
  });
}

/** The key `omega chat <args> --json hello` sends, or the refusal it prints. */
async function sentKey(at: ReturnType<typeof place>, args: readonly string[]): Promise<string> {
  const sent = new Set<string>();
  const out: string[] = [];
  vi.stubGlobal(
    "fetch",
    markTestFetch(async (url, init) => {
      if (!String(url).includes("/chat/completions")) return Response.json({ data: [] });
      sent.add(`${new URL(String(url)).host} ${new Headers(init?.headers).get("authorization")}`);
      const choice = {
        index: 0,
        delta: { content: "ok" },
        message: { role: "assistant", content: "ok" },
        finish_reason: "stop",
      };
      return String(init?.body).includes('"stream":true')
        ? new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          })
        : Response.json({ choices: [choice] });
    }),
  );
  await chatCommand([...args, "--json", "hello"], {
    env: at.env,
    workspace: at.workspace,
    isTty: false,
    color: false,
    stdout: { write: (chunk: string) => (out.push(chunk), true) },
  });
  return sent.size > 0 ? [...sent].join(", ") : out.join("");
}

/** A launch at a terminal that asks about the key, and a person who presses Enter once the question is there. */
async function launchAndPressEnter(args: readonly string[], env: NodeJS.ProcessEnv) {
  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: () => undefined,
    resume: () => undefined,
    pause: () => undefined,
  });
  const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const input = vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as never);
  const output = vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    if (String(text).includes("Enter yes"))
      setTimeout(() => stdin.emit("data", Buffer.from("\r")), ENV_KEY_UNSEEN_MS + 100);
    return true;
  });
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  try {
    return await launchWithEnvKeyQuestion(args, { env }, true);
  } finally {
    if (tty === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
    else Object.defineProperty(process.stdout, "isTTY", tty);
    input.mockRestore();
    output.mockRestore();
  }
}

describe("GOOGLE_API_KEY for the google provider", () => {
  const GOOGLE = "generativelanguage.googleapis.com Bearer";

  it("is used when it is the only key, with --backend google and with --model google/<id>", async () => {
    const at = place({ GOOGLE_API_KEY: "shared-key" });
    expect(await sentKey(at, ["--backend", "google"])).toBe(`${GOOGLE} shared-key`);
    expect(await sentKey(at, ["--model", "google/gemini-3.5-flash-lite"])).toBe(
      `${GOOGLE} shared-key`,
    );
  }, 60_000);

  it("gives way to GEMINI_API_KEY, to a key file and to a saved key", async () => {
    const both = place({ GOOGLE_API_KEY: "shared-key", GEMINI_API_KEY: "gemini-key" });
    const file = place({ GOOGLE_API_KEY: "shared-key" });
    writeFileSync(path.join(file.home, "google.key"), "file-key\n", { mode: 0o600 });
    const saved = place({ GOOGLE_API_KEY: "shared-key" });
    await save(saved.home, "google");
    for (const args of [
      ["--backend", "google"],
      ["--model", "google/gemini-3.5-flash-lite"],
    ]) {
      expect(await sentKey(both, args), args.join(" ")).toBe(`${GOOGLE} gemini-key`);
      expect(await sentKey(file, args), args.join(" ")).toBe(`${GOOGLE} file-key`);
      expect(await sentKey(saved, args), args.join(" ")).toBe(`${GOOGLE} saved-key`);
    }
    expect((await storedChatChoice([], saved.env))?.credential).toBe("key");
    expect(
      await savedKeyNotInUseLine("google", "saved-key", saved.env, saved.home),
    ).toBeUndefined();
  }, 60_000);

  it.each(["GEMINI_API_KEY", "GOOGLE_API_KEY"])(
    "%s: beside a Google account it is sent once the person said yes to it, and only then",
    async (name) => {
      const signedIn = async () => {
        const at = place({ [name]: "asked-key" });
        await new OmegaConnectStore({ dir: at.home }).setCredential({
          vendor: "google",
          authMode: "oauth",
          secret: new RedactedSecret("account-token", "test"),
          expiresAt: Date.now() + 3_600_000,
          source: "reuse",
        });
        return at;
      };
      const at = await signedIn();
      const account = "cloudcode-pa.googleapis.com Bearer account-token";
      const question = await envKeyToAsk(["--workspace", at.workspace], { env: at.env }, true);
      expect(question).toEqual({ vendor: "google", envVar: name });
      const offered = () => ({
        script: firstEnvKeyVendor(at.env),
        list: detectProviders(at.env).find((each) => each.vendor === "google")?.via,
      });
      expect(offered()).toEqual({ script: undefined, list: "none" });
      const inUse = () =>
        inspectFastAuthStatus(at.env).vendors.find((entry) => entry.vendor === "google");
      expect(inUse()).toMatchObject({ source: "store", authMode: "oauth" });
      expect((await inspectSetupStoredCredentials(at.env)).vendors).toEqual([]); // `omega setup --check` counts no sign-in either
      expect(await sentKey(at, [])).not.toContain("asked-key");
      const byModel = ["--model", "google/gemini-3.5-flash-lite"];
      expect(await sentKey(at, ["--backend", "google"])).toBe(account);
      expect(await sentKey(at, byModel)).toBe(account);
      expect(rememberEnvKey(at.env, name)).toBe(true);
      expect(offered()).toEqual({ script: "google", list: "env" });
      expect((await personChatChoice([], at.env))?.credential).toEqual({ envVar: name });
      // `omega auth status` names the key too, in both of its forms, and shows nothing of the account beside it.
      expect(inUse()).toEqual({
        vendor: "google",
        configured: true,
        source: "env",
        credentialSource: "environment",
        authMode: "apiKey",
        envVar: name,
        overrideNote: `using ${name} from the environment; your saved default account is not used`,
      });
      expect(onlySharedKeySet(at.env)).toBe(false); // the account is there too
      const lines: string[] = [];
      await authCommand(["status"], {
        env: at.env,
        store: new OmegaConnectStore({ dir: at.home }),
        stdout: { write: (chunk: string) => (lines.push(chunk), true) },
        probeClaudeCodeAuth: async () => ({ loggedIn: false }) as never,
      });
      expect(/^ {2}google: .*$/mu.exec(lines.join(""))?.[0]).toBe(
        `  google: apiKey (env ${name}) **** — using ${name} from the environment; your saved default account is not used`,
      );
      expect(await sentKey(at, [])).toBe(`${GOOGLE} asked-key`);
      expect(await sentKey(at, ["--backend", "google"])).toBe(`${GOOGLE} asked-key`);
      expect(await sentKey(at, byModel)).toBe(`${GOOGLE} asked-key`);
      // The yes was to this variable. Without it the account is what is left.
      expect(
        await sentKey({ ...at, env: { ...at.env, [name]: undefined } }, ["--backend", "google"]),
      ).toBe(account);
      expect(
        inspectFastAuthStatus({ ...at.env, [name]: undefined }).vendors.find(
          (entry) => entry.vendor === "google",
        ),
      ).toMatchObject({ source: "store", authMode: "oauth" });
      const other = name === "GEMINI_API_KEY" ? "GOOGLE_API_KEY" : "GEMINI_API_KEY";
      const swapped = { ...at.env, [name]: undefined, [other]: "other-key" };
      expect(await sentKey({ ...at, env: swapped }, ["--backend", "google"])).toBe(account);
      expect(
        inspectFastAuthStatus(swapped).vendors.find((entry) => entry.vendor === "google"),
      ).toMatchObject({ source: "store", authMode: "oauth" });
      // A home that could not keep the yes: it holds for the run.
      const closed = await signedIn();
      mkdirSync(path.join(closed.home, "chat-model-choice.json")); // where the yes would be written
      expect(await launchAndPressEnter(["--workspace", closed.workspace], closed.env)).toEqual({
        args: ["--workspace", closed.workspace, "--backend", "google"],
      });
      expect(await sentKey(closed, ["--backend", "google"])).toBe(`${GOOGLE} asked-key`);
    },
    60_000,
  );

  const expiresAt = Date.now() + 3_600_000;
  /** A Google account in auth.json, as `omega login --provider google --oauth` stores it, or in providers.json. */
  const saveAccount = async (at: ReturnType<typeof place>, file: "auth.json" | "providers.json") =>
    file === "auth.json"
      ? saveProviderCredential(
          {
            provider: "google",
            authMethod: "oauth_pkce",
            accessToken: "account-token",
            expiresAt: new Date(expiresAt).toISOString(),
          },
          at.env,
        )
      : await new OmegaProviderStore({ dir: at.home }).addAccount({
          providerId: "google",
          label: "own",
          authMethod: "oauth",
          material: {
            kind: "oauth",
            access: new RedactedSecret("account-token", "test"),
            expiresAt,
          },
        });
  const googleInUse = (env: NodeJS.ProcessEnv) =>
    inspectFastAuthStatus(env).vendors.find((entry) => entry.vendor === "google");

  it.each(["auth.json", "providers.json"] as const)(
    "GOOGLE_API_KEY: beside a Google account in %s it is sent once the person said yes to it, and only then",
    async (file) => {
      const signedIn = async () => {
        const at = place({ GOOGLE_API_KEY: "asked-key" });
        await saveAccount(at, file);
        return at;
      };
      const at = await signedIn();
      const account = "cloudcode-pa.googleapis.com Bearer account-token";
      expect(await envKeyToAsk(["--workspace", at.workspace], { env: at.env }, true)).toEqual({
        vendor: "google",
        envVar: "GOOGLE_API_KEY",
      });
      const offered = () => ({
        script: firstEnvKeyVendor(at.env),
        list: detectProviders(at.env).find((each) => each.vendor === "google")?.via,
      });
      expect(offered()).toEqual({ script: undefined, list: "none" }); // the account goes first
      expect(googleInUse(at.env)).toMatchObject({ source: "store", authMode: "oauth" });
      expect(await sentKey(at, [])).not.toContain("asked-key");
      expect(await sentKey(at, ["--model", "auto"])).not.toContain("account-token"); // a chat that picks for itself passes over it
      expect(await sentKey(at, ["--backend", "google"])).toBe(account);
      expect(rememberEnvKey(at.env, "GOOGLE_API_KEY")).toBe(true);
      expect(offered()).toEqual({ script: "google", list: "env" });
      expect((await personChatChoice([], at.env))?.credential).toEqual({
        envVar: "GOOGLE_API_KEY",
      });
      expect(googleInUse(at.env)).toMatchObject({
        source: "env",
        authMode: "apiKey",
        envVar: "GOOGLE_API_KEY",
        overrideNote:
          "using GOOGLE_API_KEY from the environment; your saved default account is not used",
      });
      expect(onlySharedKeySet(at.env)).toBe(false); // the account is there too
      expect(await sentKey(at, [])).toBe(`${GOOGLE} asked-key`);
      for (const args of [
        ["--backend", "google"],
        ["--model", "google/gemini-3.5-flash-lite"],
      ]) {
        expect(await sentKey(at, args), args.join(" ")).toBe(`${GOOGLE} asked-key`);
      }
      // The yes was to this variable. Without it the account is what is left.
      const gone = { ...at.env, GOOGLE_API_KEY: undefined };
      expect(await sentKey({ ...at, env: gone }, ["--backend", "google"])).toBe(account);
      expect(googleInUse(gone)).toMatchObject({ source: "store", authMode: "oauth" });
      // A home that could not keep the yes: it holds for the run.
      const closed = await signedIn();
      mkdirSync(path.join(closed.home, "chat-model-choice.json"));
      expect(await launchAndPressEnter(["--workspace", closed.workspace], closed.env)).toEqual({
        args: ["--workspace", closed.workspace, "--backend", "google"],
      });
      expect(await sentKey(closed, ["--backend", "google"])).toBe(`${GOOGLE} asked-key`);
    },
    60_000,
  );

  it("GOOGLE_API_KEY: a yes to it never puts it before a saved Google key, and status names what is sent", async () => {
    const agreed = async (save: (at: ReturnType<typeof place>) => Promise<unknown>) => {
      const at = place({ GOOGLE_API_KEY: "shared-key" });
      await save(at);
      expect(rememberEnvKey(at.env, "GOOGLE_API_KEY")).toBe(true);
      return {
        sent: await sentKey(at, ["--backend", "google"]),
        byModel: await sentKey(at, ["--model", "google/gemini-3.5-flash-lite"]),
        said: googleInUse(at.env),
      };
    };
    const keyInAuthJson = (at: ReturnType<typeof place>) =>
      saveProviderCredential(
        { provider: "google", authMethod: "api_key", accessToken: "saved-key" },
        at.env,
      );
    const keyFile = (at: ReturnType<typeof place>) =>
      writeFileSync(path.join(at.home, "google.key"), "file-key\n", { mode: 0o600 });
    expect(await agreed(async (at) => keyFile(at))).toMatchObject({
      sent: `${GOOGLE} file-key`,
      said: { source: "key-file" },
    });
    for (const saved of ["auth.json", "providers.json"] as const) {
      const both = async (at: ReturnType<typeof place>) => {
        keyFile(at);
        await saveAccount(at, saved);
      };
      expect(await agreed(both), saved).toMatchObject({
        sent: `${GOOGLE} file-key`,
        byModel: `${GOOGLE} file-key`,
        said: { source: "key-file" },
      });
      // The file holds a key the person saved, so a chat without `--backend` uses it, says so and asks about no other key.
      const at = place({ GOOGLE_API_KEY: "shared-key" });
      await both(at);
      expect(
        await envKeyToAsk(["--workspace", at.workspace], { env: at.env }, true),
        saved,
      ).toBeUndefined();
      expect(await storedChatChoice([], at.env), saved).toMatchObject({
        vendor: "google",
        credential: "key",
      });
      expect(await sentKey(at, []), saved).toBe(`${GOOGLE} file-key`);
    }
    // An account of connect.json is read before a key file, so there the agreed key is too.
    const besideConnect = await agreed(async (at) => {
      keyFile(at);
      await new OmegaConnectStore({ dir: at.home }).setCredential({
        vendor: "google",
        authMode: "oauth",
        secret: new RedactedSecret("account-token", "test"),
        expiresAt,
        source: "reuse",
      });
    });
    expect(besideConnect).toMatchObject({
      sent: `${GOOGLE} shared-key`,
      byModel: `${GOOGLE} shared-key`,
      said: { source: "env", envVar: "GOOGLE_API_KEY" },
    });
    const all = await agreed(async (at) => {
      keyFile(at);
      keyInAuthJson(at);
    });
    expect(all).toMatchObject({ sent: `${GOOGLE} file-key`, said: { source: "key-file" } });
    expect(await agreed(async (at) => keyInAuthJson(at))).toMatchObject({
      sent: `${GOOGLE} saved-key`,
      said: { source: "store", authMode: "apiKey" },
    });
    const addKey = (at: ReturnType<typeof place>) =>
      new OmegaProviderStore({ dir: at.home }).addAccount({
        providerId: "google",
        label: "key",
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret("saved-key", "test") },
      });
    const accounts = await agreed(async (at) => {
      await addKey(at);
      await saveAccount(at, "providers.json");
    });
    expect(accounts).toMatchObject({
      sent: `${GOOGLE} saved-key`,
      said: { source: "store", authMode: "apiKey" },
    });
    // The account of providers.json goes before other saved keys. It is passed over after the yes, and they keep their place.
    const besideKeyring = await agreed(async (at) => {
      keyInAuthJson(at);
      await saveAccount(at, "providers.json");
    });
    expect(besideKeyring).toMatchObject({
      sent: `${GOOGLE} saved-key`,
      said: { source: "store", authMode: "apiKey" },
    });
    const second = await agreed(async (at) => {
      await saveAccount(at, "providers.json");
      await addKey(at);
    });
    expect(second).toMatchObject({
      sent: `${GOOGLE} saved-key`,
      said: { source: "store", authMode: "apiKey" },
    });
  }, 60_000);

  it.each([
    ["openai", "OPENAI_API_KEY"],
    ["anthropic", "ANTHROPIC_API_KEY"],
    ["xai", "XAI_API_KEY"],
  ] as const)(
    "%s: a yes to its key never takes the place of an account the chat can run on",
    async (vendor, name) => {
      const at = place({ [name]: "asked-key" });
      const store = new OmegaConnectStore({ dir: at.home });
      await store.setCredential({
        vendor,
        authMode: "oauth",
        secret: new RedactedSecret("account-token", "test"),
        expiresAt: Date.now() + 3_600_000,
        source: "login",
        meta: { chatgptAccountId: "account" },
      });
      expect(rememberEnvKey(at.env, name)).toBe(true);
      expect(await resolveConnectBackend({ vendor, store, env: at.env })).toMatchObject({
        ok: true,
        source: "store",
        authMode: "oauth",
      });
      expect(
        inspectFastAuthStatus(at.env).vendors.find((entry) => entry.vendor === vendor),
      ).toMatchObject({ source: "store", authMode: "oauth" });
    },
  );

  it("is what a running chat watches only while no Google key is saved", async () => {
    const at = place({ GOOGLE_API_KEY: "shared-key" });
    const shared = await resolveLiveCredentialSnapshot("google", at.env);
    expect(shared).toMatchObject({ present: true, source: "env" });

    writeFileSync(path.join(at.home, "google.key"), "file-key\n", { mode: 0o600 });
    expect((await resolveLiveCredentialSnapshot("google", at.env)).source).toBe("key-file");
    rmSync(path.join(at.home, "google.key"));

    await save(at.home, "google");
    const saved = await resolveLiveCredentialSnapshot("google", at.env);
    expect(saved.source).toBe("store");
    expect(
      (await resolveLiveCredentialSnapshot("google", { ...at.env, GEMINI_API_KEY: "gemini-key" }))
        .source,
    ).toBe("env");

    await new OmegaConnectStore({ dir: at.home }).clearCredential("google");
    expect(await resolveLiveCredentialSnapshot("google", at.env)).toEqual(shared);
  });

  it("is what `omega auth status` names only while no Google key is saved", async () => {
    expect(CONNECT_VENDORS.flatMap((vendor) => VENDOR_PROFILES[vendor].sharedKeyEnv ?? [])).toEqual(
      [FAST_SHARED_KEY_ENV],
    );
    const at = place({ GOOGLE_API_KEY: "shared-key" });
    const shown = (env: NodeJS.ProcessEnv) =>
      inspectFastAuthStatus(env).vendors.find((entry) => entry.vendor === "google");
    expect(shown(at.env)).toMatchObject({ source: "env", envVar: "GOOGLE_API_KEY" });

    await save(at.home, "google");
    expect(shown(at.env)).toMatchObject({ configured: true, source: "store" });
    expect(shown(at.env)?.overrideNote).toBeUndefined();
    expect(shown({ ...at.env, GEMINI_API_KEY: "gemini-key" })?.overrideNote).toContain(
      "using GEMINI_API_KEY from the environment",
    );

    writeFileSync(path.join(at.home, "google.key"), "file-key\n", { mode: 0o600 });
    expect(shown(at.env)).toMatchObject({ source: "key-file" });
  });

  it("comes after every other provider's key where the chat picks one itself", async () => {
    const at = place({ GOOGLE_API_KEY: "shared-key", ZAI_API_KEY: "zai-key" });
    expect(firstEnvKeyVendor(at.env)).toBe("zai");
    expect(await envKeyToAsk(["--workspace", at.workspace], { env: at.env }, true)).toEqual({
      vendor: "zai",
      envVar: "ZAI_API_KEY",
    });
    expect(detectProviders(at.env).find((provider) => provider.configured)?.vendor).toBe("zai");
    const gemini = { ...at.env, GEMINI_API_KEY: "gemini-key" };
    expect(firstEnvKeyVendor(gemini)).toBe("google");
    expect(vendorsByEnvKey(gemini)).toEqual(CONNECT_VENDORS);
    expect(vendorsByEnvKey(at.env, new Set(["google"] as const))).toEqual(CONNECT_VENDORS);
    const out: string[] = [];
    expect(
      await setupCommand([], {
        stdout: { write: (chunk: string) => (out.push(chunk), true) },
        env: at.env,
        store: new OmegaConnectStore({ dir: at.home }),
        workspaceRoot: at.workspace,
        isTty: false,
      }),
    ).toBe(0);
    expect(out.join("")).toContain(
      "zai (apiKey via ZAI_API_KEY), google (apiKey via GOOGLE_API_KEY, if it is a Gemini key).",
    );
    expect(out.join("")).not.toContain("omega chat --backend google");
  });

  it("is asked about by its own name when it is the only key", async () => {
    const at = place({ GOOGLE_API_KEY: "shared-key" });
    expect(await envKeyToAsk(["--workspace", at.workspace], { env: at.env }, true)).toEqual({
      vendor: "google",
      envVar: "GOOGLE_API_KEY",
    });
    expect(vendorEnvApiKey("google", at.env)).toEqual({
      envVar: "GOOGLE_API_KEY",
      value: "shared-key",
      shared: true,
    });
    expect(chatProviderCredentialCheck("google", at.env)).toMatchObject({
      ok: true,
      detail: expect.stringContaining("GOOGLE_API_KEY"),
    });
  });

  it("does not bring google into /model auto for a chat on another provider", () => {
    const configured = (activeVendor: string): readonly string[] =>
      buildLineModeAutoModelCandidates({
        storeCreds: {},
        env: { GOOGLE_API_KEY: "shared-key", GROQ_API_KEY: "groq-key" },
        activeVendor,
        canChatOn: () => true,
        catalogModelsForVendor: () => [],
      })
        .filter((candidate) => candidate.configured)
        .map((candidate) => candidate.vendor);
    expect(configured("groq")).toEqual(["groq"]);
    expect(configured("google")).toEqual(["google", "groq"]);
  });

  it("never moves a chat on another provider to google, and is not sent there at start", async () => {
    const at = place({ GOOGLE_API_KEY: "shared-key" });
    const next = (env: NodeJS.ProcessEnv): string | undefined =>
      pickFailoverProvider({
        options: detectAllProviderOptions(env),
        currentVendor: "openai",
        tried: new Set(),
      })?.vendor;
    expect(next(at.env)).toBeUndefined();
    expect(next({ ...at.env, GROQ_API_KEY: "groq-key" })).toBe("groq");
    expect(next({ ...at.env, GEMINI_API_KEY: "gemini-key" })).toBe("google");

    const google = detectAllProviderOptions(at.env).find((option) => option.vendor === "google")!;
    expect(google.configured).toBe(true);
    expect(usableUnasked(google, ["openai", undefined])).toBe(false);
    expect(usableUnasked(google, ["google"])).toBe(true);

    const asked = async (trigger: "startup" | "manual"): Promise<readonly string[]> => {
      const hosts: string[] = [];
      await refreshModelList({
        env: at.env,
        homeDir: at.home,
        trigger,
        fetch: (async (url) => {
          hosts.push(new URL(String(url)).host);
          return Response.json({});
        }) as typeof fetch,
      });
      return hosts;
    };
    expect(await asked("startup")).not.toContain("generativelanguage.googleapis.com");
    expect(await asked("manual")).toContain("generativelanguage.googleapis.com");
  });

  it("is not asked for Google's model list while another provider has a key", async () => {
    const at = place({ GOOGLE_API_KEY: "shared-key", OPENAI_API_KEY: "openai-key" });
    const hosts: string[] = [];
    const result = await refreshModelList({
      env: at.env,
      homeDir: at.home,
      trigger: "manual",
      fetch: (async (url) => {
        hosts.push(new URL(String(url)).host);
        return Response.json({});
      }) as typeof fetch,
    });
    expect(hosts).toContain("api.openai.com");
    expect(hosts).not.toContain("generativelanguage.googleapis.com");
    expect(result.sources.find((entry) => entry.source === "google")).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining("GEMINI_API_KEY"),
    });
  });

  /** `omega doctor` where Google refuses the shared key and every other key is good. */
  async function doctor(at: ReturnType<typeof place>, ...args: readonly string[]) {
    const hosts: string[] = [];
    let out = "";
    const code = await runDoctorCommand(["--json", ...args], {
      env: { ...at.env, PATH: "" },
      workspace: at.workspace,
      fetch: (async (url, init) => {
        hosts.push(new URL(String(url)).host);
        let sent = String(url);
        new Headers(init?.headers).forEach((value) => (sent += ` ${value}`));
        return /shared-key|refused-key/u.test(sent)
          ? Response.json({ error: { message: "API key not valid" } }, { status: 400 })
          : Response.json({ data: [], models: [] });
      }) as typeof fetch,
      stdout: { write: (chunk: string) => ((out += chunk), true) },
    });
    const { checks } = JSON.parse(out) as {
      checks: { id: string; status: string; measured: string }[];
    };
    const row = (id: string) => checks.find((check) => check.id === id);
    return { code, hosts, credentials: row("credentials"), backend: row("chat-backend") };
  }

  it("is not checked by `omega doctor --online` beside another provider's key", async () => {
    const at = place({ GOOGLE_API_KEY: "shared-key", GROQ_API_KEY: "groq-key" });
    const seen = await doctor(at, "--online");
    expect(seen.credentials).toMatchObject({ status: "ok", measured: "verified: groq" });
    expect(seen).toMatchObject({ code: 0, hosts: ["api.groq.com"] });
  });

  it("gives way to the key file or the saved key that the chat uses, in `omega doctor --online`", async () => {
    const file = place({ GOOGLE_API_KEY: "shared-key" });
    writeFileSync(path.join(file.home, "google.key"), "file-key\n", { mode: 0o600 });
    const saved = place({ GOOGLE_API_KEY: "shared-key" });
    await save(saved.home, "google");
    const gemini = place({ GOOGLE_API_KEY: "shared-key", GEMINI_API_KEY: "gemini-key" });
    for (const at of [file, saved, gemini]) {
      expect(await doctor(at, "--online")).toMatchObject({
        code: 0,
        hosts: ["generativelanguage.googleapis.com"],
        credentials: { status: "ok", measured: "verified: google" },
      });
    }
    // A refused key file is a warning: the doctor did not look at key files before, so a script goes on.
    writeFileSync(path.join(file.home, "google.key"), "refused-key\n", { mode: 0o600 });
    const refused = await doctor(file, "--online");
    expect(refused).toMatchObject({ code: 0, credentials: { status: "warn" } });
    expect(refused.credentials?.measured).toMatch(/^key rejected: google key file \(HTTP 400/);
    const both = place({ GOOGLE_API_KEY: "shared-key", GROQ_API_KEY: "refused-key" });
    writeFileSync(path.join(both.home, "google.key"), "refused-key\n", { mode: 0o600 });
    expect(await doctor(both, "--online")).toMatchObject({
      code: 1,
      credentials: { status: "fail" },
    });

    const other = place({ GOOGLE_API_KEY: "shared-key" });
    await save(other.home, "groq");
    expect(await doctor(other, "--online")).toMatchObject({ code: 0, hosts: ["api.groq.com"] });
  });

  it("is sent nowhere by `omega doctor --online` when it is all there is", async () => {
    const at = place({ GOOGLE_API_KEY: "shared-key" });
    for (const args of [[], ["--online"]]) {
      const seen = await doctor(at, ...args);
      expect(seen).toMatchObject({ code: 0, hosts: [], credentials: { status: "warn" } });
      expect(seen.credentials?.measured).toMatch(/^none connected \(GOOGLE_API_KEY is set/);
    }
    const none = await doctor(place({}), "--online");
    expect(none).toMatchObject({ code: 0, credentials: { measured: "none connected" } });
  });

  it("is never what `omega doctor --fix` moves a chat to", async () => {
    const fixed = async (keys: NodeJS.ProcessEnv): Promise<string> => {
      const at = place(keys);
      const config = projectChatConfigPath(at.workspace);
      mkdirSync(path.dirname(config), { recursive: true });
      writeFileSync(config, JSON.stringify({ chat: { backend: "echo", model: "echo" } }));
      await doctor(at, "--fix");
      return (JSON.parse(readFileSync(config, "utf8")) as { chat: { backend: string } }).chat
        .backend;
    };
    expect(await fixed({ GOOGLE_API_KEY: "shared-key" })).toBe("echo");
    expect(await fixed({ GOOGLE_API_KEY: "shared-key", ZAI_API_KEY: "zai-key" })).toBe("zai");
    expect(await fixed({ GEMINI_API_KEY: "gemini-key" })).toBe("google");
  });

  it("is named where setup was closed, and does not hide a sign-in that was found", () => {
    const at = place({ GOOGLE_API_KEY: "shared-key", PATH: "" });
    expect(
      setupRecapModelLine(detectAllProviderOptions(at.env), { keylessFallback: true }, at.env),
    ).toContain("key found (GOOGLE_API_KEY), not in use");
    mkdirSync(path.join(at.env.HOME!, ".codex"));
    writeFileSync(path.join(at.env.HOME!, ".codex", "auth.json"), "{}");
    expect(foundLoginWelcome(at.env, at.workspace)).toContain("not used yet: ChatGPT (Codex)");
    expect(foundLoginWelcome({ ...at.env, GEMINI_API_KEY: "k" }, at.workspace)).toBeUndefined();
  });
});
