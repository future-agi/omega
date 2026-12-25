import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { resolveChatBackend } from "./backend-resolution.js";
import { createProfile, profileConnectStore, setActiveProfile } from "./profiles.js";

const FROM_ENV = ["sk", "test", "fromenv"].join("-");
const LINE =
  "omega chat: the OpenAI sign-in of the last chat is not used any more; OpenAI bills each request with the key in OPENAI_API_KEY. To sign in again: omega login openai --oauth\n";

describe("a script whose sign-in is gone", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-billing-notice-"));
    env = { HOME: home, OMEGA_HOME: home, OPENAI_API_KEY: FROM_ENV };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  const signIn = (store = new OmegaConnectStore({ env })) =>
    store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret(["test", "token"].join("-")),
      source: "login",
    });
  const start = async (
    kind: "script" | "chat" | "other" = "script",
    chosen = ["--backend", "openai"],
  ) => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(
      (text) => (lines.push(String(text)), true),
    );
    const resolved = await resolveChatBackend({ env }, chosen, {
      ...(kind === "other" ? {} : { chatTurns: true }),
      ...(kind === "chat" ? { onNotice: (line: string) => void lines.push(line) } : {}),
    });
    vi.restoreAllMocks();
    expect(resolved.ok).toBe(true);
    return lines;
  };

  it("goes on with the key of the environment and says once that it is billed", async () => {
    await signIn();
    expect(await start()).toEqual([]);
    await new OmegaConnectStore({ env }).clearCredential("openai");
    expect(await start("other")).toEqual([]);
    expect(await start()).toEqual([LINE]);
    expect(await start()).toEqual([]);
    await signIn();
    expect(await start()).toEqual([]);
    await new OmegaConnectStore({ env }).clearCredential("openai");
    expect(await start()).toEqual([LINE]);
  });

  it("says it for a model named with its provider too", async () => {
    const named = ["--model", "openai/gpt-4o"];
    await signIn();
    expect(await start()).toEqual([]);
    await new OmegaConnectStore({ env }).clearCredential("openai");
    expect(await start("script", named)).toEqual([LINE]);
    expect(await start("script", named)).toEqual([]);
    expect(await start()).toEqual([]);
  });

  it("remembers no more than the provider, the profile and the kind, and says nothing without that", async () => {
    await signIn();
    await start();
    const file = path.join(home, "default-model-notices.json");
    const kept = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(Object.entries(kept).filter(([key]) => key.includes("credential"))).toEqual([
      ["openai credential in default", "sign-in"],
    ]);
    await new OmegaConnectStore({ env }).clearCredential("openai");
    writeFileSync(file, "{ not json");
    expect(await start()).toEqual([]);
  });

  it("says nothing while the requests go to an address of the person's own or to the gateway", async () => {
    await signIn();
    expect(await start()).toEqual([]);
    env.OPENAI_BASE_URL = "http://127.0.0.1:9/v1";
    expect(await start()).toEqual([]);
    expect(await start("script", ["--model", "openai/gpt-4o"])).toEqual([]);
    delete env.OPENAI_BASE_URL;
    expect(await start()).toEqual([]);
    await new OmegaConnectStore({ env }).clearCredential("openai");
    for (const other of ["http://127.0.0.1:9/v1", "https://gateway.futureagi.com/v1"]) {
      env.OPENAI_BASE_URL = other;
      expect(await start()).toEqual([]);
    }
    delete env.OPENAI_BASE_URL;
    expect(await start()).toEqual([LINE]);
  });

  it("names a saved key, never its value", async () => {
    await signIn();
    await start("chat");
    delete env.OPENAI_API_KEY;
    await new OmegaConnectStore({ env }).setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(FROM_ENV),
      source: "manual",
    });
    const lines = await start();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("with your saved key");
    expect(lines[0]).not.toContain(FROM_ENV);
  });

  it("says nothing, and remembers nothing, for a person who only has a key", async () => {
    expect(await start()).toEqual([]);
    expect(readFileSync(path.join(home, "default-model-notices.json"), "utf8")).not.toContain(
      "credential",
    );
  });

  it("does not take the sign-in of another profile for the last one", async () => {
    createProfile({ env, name: "work" });
    setActiveProfile(env, "work");
    await signIn(profileConnectStore(env));
    expect(await start()).toEqual([]);
    setActiveProfile(env, "default");
    expect(await start()).toEqual([]);
  });
});
