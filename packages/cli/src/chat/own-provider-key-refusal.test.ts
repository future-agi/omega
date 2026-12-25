/** A provider the person added refuses its key: the chat names it, its address and the way that works for it. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetModelRegistryCache,
  setModelRegistryProjectRoot,
} from "../connect/model-registry-overlay.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { noteConnectedAddress } from "./custom-providers/connected-address.js";
import {
  ownProviderKeyRefusal,
  ownProviderKeyRefusalLine,
  withOwnProviderKeyFix,
} from "./own-provider-key-refusal.js";
import { createLiveTuiController } from "./tui/live-controller.js";

const WRONG_KEY = "wrong-key-canary-1";
const REFUSED = `401 {"error":{"message":"Incorrect API key provided: ${WRONG_KEY}"}}`;
const CARD = [
  "Message failed: the AI provider rejected the current credential.",
  "Fix: type /login to sign in again or choose an API key.",
  "Diagnosis: route=m1 · status=HTTP 401 · cause=authentication · next=reauthenticate with /login or check the API key",
  "Details withheld.",
  "[TUI-TURN-001]",
].join("\n");

let root: string;
let env: NodeJS.ProcessEnv;
let server: Server;
let baseUrl: string;

async function writeProviders(): Promise<string> {
  const store = new OmegaProviderStore({ env });
  const account = await store.addAccount({
    providerId: "stored",
    authMethod: "api-key",
    label: "stored key",
    material: { kind: "api-key", secret: new RedactedSecret(WRONG_KEY, "stored") },
  });
  const provider = (auth: Record<string, unknown>) => ({ baseUrl, auth, defaultModel: "m1" });
  writeFileSync(
    path.join(root, "home", "models.json"),
    JSON.stringify({
      version: 1,
      providers: {
        fromenv: provider({ env: "TEAM_KEY" }),
        stored: provider({ credential: account.id }),
        nokey: provider({ none: true }),
      },
      models: ["fromenv", "stored", "nokey"].map((id) => ({
        id: "m1",
        provider: id,
        contextWindow: 200_000,
      })),
    }),
  );
  resetModelRegistryCache();
  return account.id;
}

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "omega-own-key-"));
  mkdirSync(path.join(root, "home"));
  mkdirSync(path.join(root, "project"));
  env = {
    OMEGA_HOME: path.join(root, "home"),
    HOME: path.join(root, "home"),
    TEAM_KEY: WRONG_KEY,
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  setModelRegistryProjectRoot(path.join(root, "project"));
  server = createServer((_request, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(REFUSED.slice(4));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  setModelRegistryProjectRoot(undefined);
  resetModelRegistryCache();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

describe("the advice for a provider the person added", () => {
  it("names the provider, its address and where its key comes from", async () => {
    const account = await writeProviders();
    expect(ownProviderKeyRefusal("FromEnv", env)).toMatchObject({
      refused: `fromenv (${baseUrl}) refused the key in $TEAM_KEY.`,
      inChat: "leave Omega, correct $TEAM_KEY, and start Omega again.",
    });
    expect(ownProviderKeyRefusal("stored", env)).toMatchObject({
      refused: `stored (${baseUrl}) refused its stored key.`,
      inChat: `type /provider rotate ${account} to enter the right key, then resend.`,
      inShell: expect.stringContaining(`omega provider rotate ${account}`),
    });
    expect(ownProviderKeyRefusal("nokey", env)?.refused).toBe(
      `nokey (${baseUrl}) asks for a key, and it was added without one.`,
    );
    noteConnectedAddress("nokey", "https://name:hunter2pass@llm.test/v1");
    const shown = JSON.stringify(ownProviderKeyRefusal("nokey", env));
    expect(shown).toContain("@llm.test/v1");
    expect(shown).not.toContain("hunter2pass");
  });

  it("changes the card of a refused key only, and only for an added provider", async () => {
    await writeProviders();
    expect(withOwnProviderKeyFix(CARD, "fromenv", env).split("\n")).toEqual([
      "Message failed: the AI provider rejected the current credential.",
      `fromenv (${baseUrl}) refused the key in $TEAM_KEY.`,
      "Fix: leave Omega, correct $TEAM_KEY, and start Omega again.",
      "Diagnosis: route=m1 · status=HTTP 401 · cause=authentication · next=give fromenv the right key",
      "Details withheld.",
      "[TUI-TURN-001]",
    ]);
    expect(withOwnProviderKeyFix(CARD, "openai", env)).toBe(CARD);
    const other = CARD.replace("rejected the current credential", "is busy");
    expect(withOwnProviderKeyFix(other, "fromenv", env)).toBe(other);
    expect(ownProviderKeyRefusalLine("503 busy", "fromenv", env)).toBeUndefined();
    expect(ownProviderKeyRefusalLine(REFUSED, "openai", env)).toBeUndefined();
  });
});

describe("in a chat", () => {
  it.each(["fromenv", "stored"])(
    "the full-screen card says so for %s",
    async (id) => {
      await writeProviders();
      const controller = createLiveTuiController({
        args: ["--backend", id, "--no-society-auto"],
        workspaceRoot: path.join(root, "project"),
        io: { env },
      });
      const said: string[] = [];
      const handlers = {
        onMessage: (message: { readonly text: string }) => said.push(message.text),
        onStatus: () => undefined,
        onModelOptions: () => undefined,
      };
      await controller.start(
        new Proxy(handlers, {
          get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
        }) as never,
      );
      controller.submit("hello");
      await vi.waitFor(() => expect(said.join("\n")).toContain("Message failed"), 30_000);
      const card = said.find((text) => text.startsWith("Message failed"))!;
      expect(card).toContain(`${id} (${baseUrl}) refused`);
      expect(card).toContain(id === "stored" ? "/provider rotate acct_" : "correct $TEAM_KEY");
      expect(card).not.toContain("/login");
      expect(said.join("\n")).not.toContain(WRONG_KEY);
      await controller.stop?.();
    },
    60_000,
  );

  it.each([[["--json"]], [[]]])(
    "one message (%j) says so on standard error, and standard output keeps its text",
    async (flags) => {
      await writeProviders();
      const written = { stdout: "", stderr: "" };
      const spies = (["stdout", "stderr"] as const).map((name) =>
        vi.spyOn(process[name], "write").mockImplementation((chunk) => {
          written[name] += String(chunk);
          return true;
        }),
      );
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(path.join(root, "project"));
      try {
        const { runMain } = await import("../cli-main.js");
        await runMain(["chat", "--backend", "fromenv", ...flags, "hi"]);
      } finally {
        for (const spy of [...spies, cwd]) spy.mockRestore();
        process.exitCode = undefined;
      }
      expect(written.stderr).toContain(
        `omega chat: fromenv (${baseUrl}) refused the key in $TEAM_KEY. Correct $TEAM_KEY, then run this again.\n`,
      );
      expect(written.stdout).toContain(
        "fromenv refused the credential. Fix it, then run this command again.",
      );
      expect(written.stdout).not.toContain("$TEAM_KEY");
      expect(written.stdout + written.stderr).not.toContain(WRONG_KEY);
    },
    60_000,
  );
});
