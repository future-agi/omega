import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand, loginCommand, type AuthCommandIo } from "./auth-command.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";

/** One credential per vendor: a second account takes the place of the first, and the shell says it before. */
describe("a sign-in over a stored credential", () => {
  let home: string;
  let events: string[];
  let account: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-replaced-credential-"));
    events = [];
    account = "first";
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const io = (profile?: string): AuthCommandIo => ({
    stdout: { write: (text: string) => (events.push(text), true) },
    env: {
      OMEGA_HOME: home,
      HOME: home,
      ...(profile !== undefined ? { OMEGA_PROFILE: profile } : {}),
    },
    workspaceRoot: home,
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
          access_token: `${account}-account-access`,
          refresh_token: `${account}-refresh`,
          expires_in: 3600,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      )) as typeof fetch,
    execGcloud: async () => "",
  });
  const signIn = async (name: string, profile?: string): Promise<string> => {
    account = name;
    events = [];
    expect(
      await loginCommand(
        ["xai", "--oauth", "--device", "--accept-subscription-terms"],
        io(profile),
      ),
      events.join(""),
    ).toBe(0);
    return events.join("");
  };
  const storedToken = async (profile?: string): Promise<string | undefined> =>
    (
      await new OmegaConnectStore({ env: io(profile).env! }).load()
    ).credentials.xai?.secret.reveal();

  it("says it before the address to open, without the token, and stores the second account", async () => {
    expect(await signIn("first")).not.toContain("already stored");
    const text = await signIn("second");
    expect(text).toContain("Note: an account sign-in is already stored for xai; this");
    expect(text).toContain("this account sign-in replaces it. To keep both, ");
    expect(text).toMatch(/replaces it[\s\S]*https:\/\/sign-in\.example\.com\/device/u);
    expect(text).not.toContain("first-account-access");
    expect(await storedToken()).toBe("second-account-access");
  });

  it("says nothing when the provider has ended the first account", async () => {
    await signIn("first");
    await new OmegaConnectStore({ env: io().env! }).markEnded("xai", { why: "revoked" });
    expect(await signIn("second")).not.toContain("already stored");
    expect(await storedToken()).toBe("second-account-access");
  });

  it("says it before the browser opens", async () => {
    const key = ["login", "--google", "--api-key", "--key", "placeholder-gemini-value"];
    expect(await authCommand(key, io()), events.join("")).toBe(0);
    events = [];
    // Google's sign-in takes any free local port.
    const args = [
      "google",
      "--oauth",
      "--browser",
      "--client-id",
      "own-client",
      "--accept-subscription-terms",
    ];
    const code = await loginCommand(args, {
      ...io(),
      openBrowser: () => void events.push("BROWSER"),
      autoCallback: (url) => ({ code: "c", state: new URL(url).searchParams.get("state") ?? "" }),
    });
    expect(code, events.join("")).toBe(0);
    expect(events.join("")).toMatch(/an API key is already stored for google[\s\S]*BROWSER/u);
  });

  it("keeps both accounts when the second one signs in with a profile, as the note says", async () => {
    await signIn("first");
    expect(await signIn("second", "work")).not.toContain("already stored");
    expect(await storedToken()).toBe("first-account-access");
    expect(await storedToken("work")).toBe("second-account-access");
  });

  it("says it between a key and an account, and nothing for a new key over an old one", async () => {
    const key = async (value: string): Promise<string> => {
      events = [];
      expect(await authCommand(["login", "--xai", "--api-key", "--key", value], io())).toBe(0);
      return events.join("");
    };
    expect(await key("placeholder-key-one")).not.toContain("already stored");
    expect(await key("placeholder-key-two")).not.toContain("already stored");
    expect(await signIn("first")).toContain("Note: an API key is already stored for xai; this");
    expect(await key("placeholder-key-three")).toContain(
      "Note: an account sign-in is already stored for xai; this",
    );
  });

  it("says it for an imported sign-in too: Google Cloud, Azure and a login of another tool", async () => {
    writeFileSync(
      path.join(home, "application_default_credentials.json"),
      JSON.stringify({
        type: "authorized_user",
        client_id: "client",
        client_secret: "placeholder",
        refresh_token: "placeholder-refresh",
      }),
    );
    const imported =
      (vendor: "azure" | "qwen"): AuthCommandIo["readQwen"] =>
      async () => ({
        ok: true,
        credential: { vendor, authMode: "oauth", secret: new RedactedSecret("placeholder-token") },
      });
    const run = async (args: readonly string[]): Promise<string> => {
      events = [];
      const code = await authCommand(["login", ...args, "--accept-subscription-terms"], {
        ...io(),
        env: { ...io().env, CLOUDSDK_CONFIG: home },
        readAzureCli: imported("azure") as NonNullable<AuthCommandIo["readAzureCli"]>,
        readQwen: imported("qwen") as NonNullable<AuthCommandIo["readQwen"]>,
      });
      expect(code, events.join("")).toBe(0);
      return events.join("");
    };
    for (const args of [
      ["--vertex", "--oauth"],
      ["--azure", "--reuse"],
      ["--qwen", "--reuse"],
    ]) {
      expect(await run(args), args[0]).not.toContain("already stored");
      expect(await run(args), args[0]).toContain(
        `Note: an account sign-in is already stored for ${args[0]!.slice(2)}; this account sign-in replaces it.`,
      );
    }
  });
});
