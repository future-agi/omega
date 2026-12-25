import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authCommand, loginCommand, type AuthCommandIo } from "../auth-command.js";
import { OmegaConnectStore } from "./store.js";

function output(): AuthCommandIo["stdout"] {
  return { write: () => true };
}

describe("Vertex ADC auth command", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("imports the foreign ADC file read-only into Omega's credential store", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-vertex-auth-"));
    dirs.push(home);
    const config = path.join(home, "gcloud");
    mkdirSync(config, { recursive: true });
    const adcPath = path.join(config, "application_default_credentials.json");
    const adcText = JSON.stringify({
      type: "authorized_user",
      client_id: "fixture-client",
      client_secret: "fixture-secret",
      refresh_token: "fixture-refresh",
      quota_project_id: "fixture-project",
    });
    writeFileSync(adcPath, adcText);
    const store = new OmegaConnectStore({ dir: path.join(home, "omega") });
    const code = await authCommand(["login", "--vertex", "--adc"], {
      stdout: output(),
      stderr: output(),
      env: { CLOUDSDK_CONFIG: config } as NodeJS.ProcessEnv,
      store,
      fetch: (async () =>
        Response.json({ access_token: "fixture-access", expires_in: 3600 })) as typeof fetch,
      execGcloud: async (args) => (args[0] === "config" ? "fixture-project" : ""),
    });
    expect(code).toBe(0);
    expect(readFileSync(adcPath, "utf8")).toBe(adcText);
    const credential = (await store.load()).credentials.vertex;
    expect(credential?.authMode).toBe("oauth");
    expect(credential?.source).toBe("login");
    expect(credential?.refreshToken?.reveal()).toBe("fixture-refresh");
    expect(credential?.meta?.projectId).toBe("fixture-project");
    expect(credential?.secret.reveal()).toBe("fixture-access");
  });

  it("omega login vertex --oauth uses the gcloud sign-in; without one it says how to make it", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-vertex-words-"));
    dirs.push(home);
    const run = async (args: readonly string[], login: typeof loginCommand): Promise<{ readonly code: number; readonly err: string }> => {
      const err: string[] = [];
      const code = await login(args, {
        stdout: output(),
        stderr: { write: (text: string) => (err.push(text), true) },
        env: { CLOUDSDK_CONFIG: home, OMEGA_HOME: path.join(home, "omega") } as NodeJS.ProcessEnv,
        isTty: true,
        prompt: async () => {
          throw new Error("no API key may be asked for");
        },
        fetch: (async () => Response.json({ access_token: "fixture-access", expires_in: 3600 })) as typeof fetch,
        execGcloud: async () => "",
      });
      return { code, err: err.join("") };
    };
    const ways: ReadonlyArray<readonly [readonly string[], typeof loginCommand]> = [
      [["vertex", "--oauth"], loginCommand],
      [["vertex", "--device"], loginCommand],
      [["login", "--vertex", "--oauth"], authCommand],
    ];
    for (const [args, login] of ways) {
      const missing = await run(args, login);
      expect(missing.code, args.join(" ")).toBe(1);
      expect(missing.err).toContain("run `gcloud auth application-default login`, then `omega login vertex --oauth` again");
      expect(missing.err).toContain("GOOGLE_APPLICATION_CREDENTIALS");
      expect(missing.err).not.toContain("device-code");
    }
    writeFileSync(
      path.join(home, "application_default_credentials.json"),
      JSON.stringify({ type: "authorized_user", client_id: "fixture-client", client_secret: "fixture-secret", refresh_token: "fixture-refresh" }),
    );
    for (const [args, login] of ways) {
      const signedIn = await run(args, login);
      expect(signedIn.code, args.join(" ")).toBe(0);
      expect(signedIn.err).toContain("Note: `omega chat` needs a Google Cloud project for vertex and none is set. Set GOOGLE_CLOUD_PROJECT to its id.\n");
    }
  });

  it("--default makes vertex the default only when a Google Cloud project is known, which the chat needs", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-vertex-default-"));
    dirs.push(home);
    const config = path.join(home, "config.json");
    writeFileSync(
      path.join(home, "application_default_credentials.json"),
      JSON.stringify({ type: "authorized_user", client_id: "fixture-client", client_secret: "fixture-secret", refresh_token: "fixture-refresh" }),
    );
    const run = async (env: NodeJS.ProcessEnv): Promise<string> => {
      const out: string[] = [];
      const code = await loginCommand(["vertex", "--adc", "--default"], {
        stdout: { write: (text: string) => (out.push(text), true) },
        env: { CLOUDSDK_CONFIG: home, OMEGA_HOME: home, ...env },
        workspaceRoot: home,
        isTty: false,
        fetch: (async () => Response.json({ access_token: "fixture-access", expires_in: 3600 })) as typeof fetch,
        execGcloud: async () => "",
      });
      expect(code).toBe(0);
      return out.join("");
    };
    // Also not when no provider is the default yet: the next key or account becomes it.
    expect(await run({})).toContain("so --default changes nothing. Set GOOGLE_CLOUD_PROJECT to its id.");
    expect(existsSync(config)).toBe(false);
    // Still a plain chat takes the stored sign-in once the environment names a project.
    const env = { HOME: home, OMEGA_HOME: home };
    expect([...(await storedChatVendors(env)).keys()]).toEqual([]);
    expect([...(await storedChatVendors({ ...env, GOOGLE_CLOUD_PROJECT: "fixture-project" })).keys()]).toEqual(["vertex"]);
    writeFileSync(config, JSON.stringify({ backend: "groq" }));
    expect(await run({})).toContain("so --default changes nothing.");
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ backend: "groq" });
    expect(await run({ GOOGLE_CLOUD_PROJECT: "fixture-project" })).not.toContain("--default");
    expect(JSON.parse(readFileSync(config, "utf8"))).toMatchObject({ backend: "vertex" });
  });

  it("omega login vertex still asks for an API key and stores it, after naming the sign-in the chat uses", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-vertex-key-"));
    dirs.push(home);
    vi.stubEnv("PATH", home); // the check after storing looks for a gcloud on this machine
    const env = { CLOUDSDK_CONFIG: home, OMEGA_HOME: home } as NodeJS.ProcessEnv;
    const seen: string[] = [];
    const code = await loginCommand(["vertex"], {
      stdout: output(),
      stderr: { write: (text: string) => (seen.push(text), true) },
      env,
      isTty: true,
      prompt: async (question: string) => (seen.push(question), "placeholder-key-value"),
      fetch: (async () => Response.json({ models: [] })) as typeof fetch,
      execGcloud: async () => "",
    });
    expect(code).toBe(0);
    expect(seen[0]).toContain("run `gcloud auth application-default login`, then `omega login vertex --oauth`");
    expect(seen[1]).toContain("Paste your vertex API key");
    const credential = (await new OmegaConnectStore({ dir: home }).load()).credentials.vertex;
    expect(credential?.authMode).toBe("apiKey");
    expect(credential?.secret.reveal()).toBe("placeholder-key-value");
  });

  it("omega login google --oauth names the way that works, an API key", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-google-words-"));
    dirs.push(home);
    const err: string[] = [];
    const code = await loginCommand(["google", "--oauth", "--accept-subscription-terms"], {
      stdout: output(),
      stderr: { write: (text: string) => (err.push(text), true) },
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      isTty: false,
    });
    expect(code).toBe(2);
    expect(err.join("")).toMatch(/^Gemini works with an API key: create one at https:\/\/aistudio\.google\.com\/apikey, then run `omega login google --api-key`\./);
    expect(err.join("")).toContain("--client-id <id>");
  });

  it("a vertex.key beside a vertex account without a project does not start a chat on vertex, which takes no key", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-vertex-key-"));
    dirs.push(home);
    writeFileSync(path.join(home, "vertex.key"), "fixture-key\n", { mode: 0o600 });
    await new OmegaProviderStore({ dir: home }).addAccount({
      providerId: "vertex",
      label: "own",
      authMethod: "oauth",
      material: { kind: "oauth", access: new RedactedSecret("fixture-access", "test") },
    });
    expect([...(await storedChatVendors({ HOME: home, OMEGA_HOME: home })).keys()]).toEqual([]);
  });
});
import { storedChatVendors } from "../chat/unnamed-model.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { RedactedSecret } from "./redacted-secret.js";
