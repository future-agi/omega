import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authCommand, loginCommand, type AuthCommandIo } from "./auth-command.js";
import { saveProviderCredential } from "./auth/keyring.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";
import { OmegaProviderStore } from "./providers/provider-store.js";

/** After a sign-in in the shell: one line when the next chat here would still run on (and bill) another provider. */
describe("a sign-in while the chat uses another provider", () => {
  let home: string;
  let folder: string;
  let out: string[];

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-other-provider-home-"));
    folder = mkdtempSync(path.join(tmpdir(), "omega-other-provider-folder-"));
    out = [];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(folder, { recursive: true, force: true });
  });

  const io = (): AuthCommandIo => ({
    stdout: { write: (text: string) => (out.push(text), true) },
    env: { OMEGA_HOME: home, HOME: home },
    workspaceRoot: folder,
    isTty: false,
    openBrowser: () => undefined,
    // The device sign-in opens no local port, so this file runs beside every other one.
    sleep: async () => undefined,
    fetch: (async () =>
      new Response(
        JSON.stringify({
          device_code: "device",
          user_code: "AAAA-BBBB",
          verification_uri: "https://sign-in.example.com/device",
          interval: 1,
          access_token: "account-access",
          refresh_token: "account-refresh",
          expires_in: 3600,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )) as typeof fetch,
  });
  const signIn = async (provider = "xai", ...flags: string[]): Promise<string> => {
    out = [];
    expect(
      await loginCommand(
        [provider, "--oauth", "--device", "--accept-subscription-terms", ...flags],
        io(),
      ),
      out.join(""),
    ).toBe(0);
    return out.join("");
  };
  const folderChooses = (config: unknown): string => {
    const file = path.join(folder, ".omega", "chat.config.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(config));
    return file;
  };
  const defaultBackend = (): unknown =>
    (JSON.parse(readFileSync(path.join(home, "config.json"), "utf8")) as { backend?: unknown })
      .backend;

  it("names the folder's provider, its file and the command, and changes neither", async () => {
    const file = folderChooses({ backend: "anthropic" });
    const text = await signIn();
    expect(text.trimEnd().split("\n").at(-1)).toBe(
      `Note: the chat in this folder stays on anthropic, which ${file} chooses. To use xai here: \`omega chat --backend xai\`, or change "backend" in that file.`,
    );
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ backend: "anthropic" });
  });

  it("says the same after an API key", async () => {
    folderChooses({ chat: { backend: "anthropic" } });
    expect(
      await authCommand(
        ["login", "--openai", "--api-key", "--key", "placeholder-openai-value"],
        io(),
      ),
      out.join(""),
    ).toBe(0);
    expect(out.join("")).toContain("Note: the chat in this folder stays on anthropic, which ");
  });

  it("names the default provider when that one stays, and --default changes it", async () => {
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ backend: "groq" }));
    expect((await signIn()).trimEnd().split("\n").at(-1)).toBe(
      "Note: the chat stays on groq, your default provider. To use xai: `omega chat --backend xai`. To make it the default, sign in with --default.",
    );
    expect(defaultBackend()).toBe("groq");
    expect(await signIn("xai", "--default")).not.toContain("Note: the chat");
    expect(defaultBackend()).toBe("xai");
  });

  it("says nothing when the chat already uses the provider, by id or alias, or none was chosen", async () => {
    expect(await signIn()).not.toContain("Note: the chat");
    expect(defaultBackend()).toBe("xai");
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ backend: "groq" }));
    folderChooses({ backend: "grok" });
    expect(await signIn()).not.toContain("Note: the chat");
  });

  it("never prints control characters from a folder's file", async () => {
    folderChooses({ backend: "gr\u001b[31moq\u202e" });
    expect(await signIn()).not.toMatch(/[\u001b\u202e]/u);
  });

  it("never saves or names a provider the chat cannot run on: one that only providers.json declares", async () => {
    writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({
        version: 1,
        providers: {
          acmeai: {
            label: "Acme",
            oauth: {
              authorizeUrl: "https://sso.example.com/a",
              tokenUrl: "https://sso.example.com/t",
              deviceAuthorizationUrl: "https://sso.example.com/d",
              clientId: "c",
            },
          },
        },
      }),
      { mode: 0o600 },
    );
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ backend: "groq" }));
    expect(await signIn("acmeai")).not.toContain("omega chat");
    expect((await signIn("acmeai", "--default")).trimEnd().split("\n").at(-1)).toBe(
      "Note: `omega chat` cannot run on the acmeai sign-in, so --default changes nothing.",
    );
    expect(defaultBackend()).toBe("groq");

    folderChooses({ backend: "anthropic" });
    expect(await signIn("acmeai")).not.toContain("omega chat");
    out = [];
    const key = ["login", "--acmeai", "--api-key", "--key", "placeholder-acme-value"];
    expect(await authCommand(key, io()), out.join("")).toBe(0);
    expect(out.join("")).toContain("Stored acmeai API key");
    expect(out.join("")).not.toContain("omega chat --backend acmeai");
  });

  it("never saves or names a Google account, which the chat cannot run on, and points at the API key", async () => {
    const readGemini: NonNullable<AuthCommandIo["readGemini"]> = async () => ({
      ok: true,
      credential: {
        vendor: "google",
        authMode: "oauth",
        secret: new RedactedSecret("placeholder-token"),
      },
    });
    const login = async (...flags: string[]): Promise<string> => {
      out = [];
      const args = ["google", ...flags, "--accept-subscription-terms"];
      expect(await loginCommand(args, { ...io(), readGemini }), out.join("")).toBe(0);
      return out.join("").trimEnd().split("\n").at(-1)!;
    };
    const key = "To chat with Gemini, store an API key: `omega login google --api-key`.";
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ backend: "groq" }));
    expect(await login("--reuse")).toBe(
      `Note: \`omega chat\` cannot run on the google sign-in. ${key}`,
    );
    folderChooses({ backend: "anthropic" });
    expect(await login("--reuse", "--default")).toBe(
      `Note: \`omega chat\` cannot run on the google sign-in, so --default changes nothing. ${key}`,
    );
    expect(out.join("")).not.toContain("--backend google");
    expect(defaultBackend()).toBe("groq");

    // The key does run the chat: its sign-in names the command and may become the default.
    expect(await login("--api-key", "--key", "placeholder-gemini-value")).toContain(
      "To use google here: `omega chat --backend google`",
    );
    await login("--api-key", "--key", "placeholder-gemini-value", "--default");
    expect(defaultBackend()).toBe("google");
  });

  it("saves no default for a Google account when none is set yet, and the next key becomes it", async () => {
    const credential = {
      vendor: "google",
      authMode: "oauth",
      secret: new RedactedSecret("placeholder-token"),
    } as const;
    const readGemini: NonNullable<AuthCommandIo["readGemini"]> = async () => ({
      ok: true,
      credential,
    });
    const ways = [["--reuse"], ["--oauth", "--browser", "--client-id", "own-client"]];
    for (const way of ways.flatMap((flags) => [flags, [...flags, "--default"]])) {
      const args = ["google", ...way, "--accept-subscription-terms"];
      const autoCallback = (url: string) => ({
        code: "code",
        state: new URL(url).searchParams.get("state") ?? "",
      });
      const code = await loginCommand(args, { ...io(), readGemini, autoCallback });
      expect(code, out.join("")).toBe(0);
      const stored = (await new OmegaConnectStore({ dir: home }).load()).credentials.google;
      expect(stored?.authMode, way.join(" ")).toBe("oauth");
      expect(existsSync(path.join(home, "config.json")), way.join(" ")).toBe(false);
    }
    const key = ["groq", "--api-key", "--key", "placeholder-groq-value"];
    expect(await loginCommand(key, io()), out.join("")).toBe(0);
    expect(defaultBackend()).toBe("groq");
  });

  it("does not name omega chat --backend vertex after a Vertex API key, which the chat never uses", async () => {
    folderChooses({ backend: "anthropic" });
    // A Google Cloud sign-in is found, and the project is asked of gcloud: no program lies on this PATH, so none is started.
    vi.stubEnv("PATH", folder);
    const adc = { type: "authorized_user", client_id: "c", client_secret: "s", refresh_token: "r" };
    writeFileSync(path.join(home, "application_default_credentials.json"), JSON.stringify(adc));
    const args = ["login", "--vertex", "--api-key", "--key", "placeholder-vertex-value"];
    const env = { ...io().env, CLOUDSDK_CONFIG: home, GOOGLE_CLOUD_PROJECT: "project" };
    vi.stubGlobal("fetch", io().fetch); // the check after storing asks for a token with the global fetch
    expect(await authCommand(args, { ...io(), env }), out.join("")).toBe(0);
    expect(out.join("")).toContain("Stored vertex API key");
    expect(out.join("")).not.toContain("omega chat --backend vertex");
  });

  it("never makes a Google account the default when another provider signs out", async () => {
    const store = new OmegaConnectStore({ dir: home });
    const secret = new RedactedSecret("placeholder-value");
    await store.setCredential({ vendor: "google", authMode: "oauth", secret });
    await store.setCredential({ vendor: "groq", authMode: "apiKey", secret });
    await store.setCredential({ vendor: "openai", authMode: "apiKey", secret });
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ backend: "openai" }));
    expect(await authCommand(["logout", "openai"], io()), out.join("")).toBe(0);
    expect(defaultBackend()).toBe("groq");
  });

  it.each(["providers.json", "auth.json"])(
    "nor one that is saved in %s; a key there is",
    async (file) => {
      const secret = new RedactedSecret("placeholder-value");
      const saveGoogle = async (kind: "oauth" | "api-key"): Promise<void> => {
        if (file === "auth.json") {
          const authMethod = kind === "oauth" ? "oauth_device" : "api_key";
          const accessToken = "placeholder-value";
          saveProviderCredential(
            { provider: "google", accessToken, authMethod, setActive: false },
            io().env!,
          );
          return;
        }
        await new OmegaProviderStore({ dir: home, env: io().env! }).addAccount({
          providerId: "google",
          label: kind,
          authMethod: kind,
          material:
            kind === "oauth" ? { kind: "oauth", access: secret } : { kind: "api-key", secret },
        });
      };
      const signOutOfOpenai = async (): Promise<unknown> => {
        await new OmegaConnectStore({ dir: home }).setCredential({
          vendor: "openai",
          authMode: "apiKey",
          secret,
        });
        writeFileSync(path.join(home, "config.json"), JSON.stringify({ backend: "openai" }));
        expect(await authCommand(["logout", "openai"], io()), out.join("")).toBe(0);
        return defaultBackend();
      };
      await saveGoogle("oauth");
      expect(await signOutOfOpenai()).not.toBe("google");
      await saveGoogle("api-key");
      expect(await signOutOfOpenai()).toBe("google");
    },
  );

  it("makes a Google API key the default when the provider in use signs out", async () => {
    const store = new OmegaConnectStore({ dir: home });
    const secret = new RedactedSecret("placeholder-value");
    await store.setCredential({ vendor: "google", authMode: "apiKey", secret });
    await store.setCredential({ vendor: "openai", authMode: "apiKey", secret });
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ backend: "openai" }));
    expect(await authCommand(["logout", "openai"], io()), out.join("")).toBe(0);
    expect(defaultBackend()).toBe("google");
  });
});
