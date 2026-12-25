import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { withProviderCredential, type ProviderCredential } from "../connect/provider-credential.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectVendor } from "../connect/store.js";
import {
  clearGatewayAuth,
  loadGatewayAuth,
  resolveGatewayAuthPath,
  saveGatewayAuth,
} from "../gateway-auth-store.js";
import { gatewayCredential } from "./gateway-billed-cost.js";
import { removedCredential, signedOutGoesOn, signedOutStop } from "./line-signed-out.js";

let home: string;
let env: NodeJS.ProcessEnv;
let sent: string[];
let said: string[];
const store = () => new OmegaConnectStore({ dir: path.join(home, ".omega") });
const save = (vendor: ConnectVendor, authMode: "apiKey" | "oauth" = "apiKey") =>
  store().setCredential({
    vendor,
    authMode,
    secret: new RedactedSecret(`stand-in-${vendor}`, "test"),
    source: "manual",
  });

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-line-signed-out-"));
  mkdirSync(path.join(home, "work"));
  env = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
  };
  sent = [];
  said = [];
  vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { hostname } = new URL(String(input instanceof Request ? input.url : input));
    if (typeof init?.body !== "string") throw new Error(`blocked in this test: ${hostname}`);
    sent.push(hostname);
    return Response.json({ error: { message: "stub" } }, { status: 400 });
  }) as typeof fetch);
  vi.spyOn(process.stderr, "write").mockImplementation(
    ((chunk: unknown) => (said.push(String(chunk)), true)) as typeof process.stderr.write,
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const script = async (args: readonly string[], signOut: ConnectVendor) => {
  await chatCommand(["--no-tui", "--trust-directory", "trusted", ...args], {
    isTty: false,
    workspace: path.join(home, "work"),
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    env,
    sleep: async () => {},
    stdout: { write: () => true } as never,
    stdin: (async function* () {
      yield "thanks\n";
      await store().clearCredential(signOut);
      yield "thanks\n";
      yield "thanks\n";
      yield "/exit\n";
    })() as never,
  });
  return {
    sent: [...new Set(sent)],
    said: said
      .join("")
      .split("\n")
      .filter((line) => line.includes("was removed")),
  };
};

describe("a script in a line chat whose saved key is removed", () => {
  it("goes on with the next provider under --model auto, and one line says who answers and what pays", async () => {
    await save("anthropic");
    await save("groq");
    expect(await script(["--model", "auto"], "anthropic")).toEqual({
      sent: ["api.anthropic.com", "api.groq.com"],
      said: [
        "omega: the saved anthropic key was removed. groq answers now and is paid with your saved groq key.",
      ],
    });
  }, 60_000);

  it("goes on with what it started with when it named its provider, and one line says so", async () => {
    await save("anthropic");
    await save("groq");
    expect(await script(["--backend", "anthropic"], "anthropic")).toEqual({
      sent: ["api.anthropic.com"],
      said: ["omega: the saved anthropic key was removed. This run goes on with it until it ends."],
    });
  }, 60_000);
});

describe("the texts", () => {
  const credential = (more: Partial<ProviderCredential>): ProviderCredential => ({
    vendor: "openai",
    source: "store",
    authMode: "oauth",
    held: async () => false,
    ...more,
  });
  const sending = (used: ProviderCredential) =>
    withProviderCredential({ id: "p" } as ModelProvider, used);

  it("counts only a saved credential that is really gone", async () => {
    const gone = credential({});
    expect(await removedCredential(sending(gone))).toBe(gone);
    expect(
      await removedCredential(sending(credential({ held: async () => true }))),
    ).toBeUndefined();
    expect(
      await removedCredential(sending(credential({ source: "env", authMode: "apiKey" }))),
    ).toBeUndefined();
    expect(
      await removedCredential(
        sending(credential({ held: async () => Promise.reject(new Error("busy")) })),
      ),
    ).toBeUndefined();
    expect(await removedCredential({ id: "echo" } as ModelProvider)).toBeUndefined();
  });

  it("keeps a gateway login whose file cannot be read right now, and names it when it is gone", async () => {
    const login = (accessToken: string) =>
      saveGatewayAuth(
        {
          gatewayUrl: "https://gateway.example.test",
          authMode: "device",
          accessToken,
          user: { id: "u", email: "u@example.test", name: "U" },
          org: { id: "o", name: "O", plan: "free" },
        },
        env,
      );
    login("stand-in-login");
    const used = sending(gatewayCredential(loadGatewayAuth(env), env));
    expect(await removedCredential(used)).toBeUndefined();
    writeFileSync(resolveGatewayAuthPath(env), "{ half a file");
    expect(await removedCredential(used)).toBeUndefined();
    login("stand-in-other");
    expect(await removedCredential(used)).toMatchObject({ vendor: "gateway" });
    clearGatewayAuth(env);
    const gone = await removedCredential(used);
    expect(gone && signedOutStop(gone)).toContain(
      "The saved gateway login this chat used was removed",
    );
    expect(gone && signedOutStop(gone)).toContain("omega login gateway");
  });

  it("tells a person what to do, and a script which variable pays", () => {
    expect(signedOutStop(credential({}))).toContain(
      "The saved openai sign-in this chat used was removed, so your message was not sent.",
    );
    const key = sending(credential({ source: "env", authMode: "apiKey" }));
    expect(signedOutGoesOn(credential({}), key, "openai", { OPENAI_API_KEY: "stand-in" })).toBe(
      "omega: the saved openai sign-in was removed. openai answers now and is paid with the key in OPENAI_API_KEY.",
    );
  });
});
