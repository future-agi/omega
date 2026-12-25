import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { authCommand } from "../auth-command.js";
import { chatCommand } from "../chat-command.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { createProfile, setActiveProfile } from "./profiles.js";
import { readChatModelMemory, refuseEnvKey, rememberEnvKey } from "./unnamed-model.js";

/** The yes to "Found OPENAI_API_KEY. Use OpenAI?" counts like a saved provider, so for a script too, until a sign-out. */

let unwritable = false;
vi.mock("./config.js", async (original) => {
  const real = await original<typeof import("./config.js")>();
  return {
    ...real,
    writeChatConfigFileAtomically: (
      ...args: Parameters<typeof real.writeChatConfigFileAtomically>
    ) => {
      if (unwritable) throw new Error("EROFS");
      real.writeChatConfigFileAtomically(...args);
    },
  };
});

const scratch = mkdtempSync(path.join(tmpdir(), "omega-env-key-yes-"));
let server: Server;
let baseUrl = "";
let sent: string[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    request.resume().on("end", () => {
      if (request.method !== "POST") return void response.writeHead(404).end();
      sent.push(request.headers.authorization ?? "");
      response.writeHead(200, { "content-type": "text/event-stream" });
      const part = (delta: object, finish_reason: string | null) =>
        response.write(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
        );
      part({ role: "assistant", content: "a real answer" }, null);
      part({}, "stop");
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
beforeEach(() => {
  sent = [];
  unwritable = false;
  setManagedSettingsSystemPathForTests(undefined);
});
afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(scratch, { recursive: true, force: true });
});

function place(extra: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(path.join(scratch, "case-"));
  const home = path.join(root, ".omega");
  const workspace = path.join(root, "work");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(workspace);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    HOME: root,
    OMEGA_HOME: home,
    OMEGA_NO_UPDATE_CHECK: "1",
    OPENAI_BASE_URL: baseUrl,
    OPENAI_API_KEY: "fake-env-key",
    ...extra,
  };
  return { home, workspace, env };
}
type Place = ReturnType<typeof place>;

function sinks() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: { write: (text: string) => out.push(text) > 0 },
      stderr: { write: (text: string) => err.push(text) > 0 },
    },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

async function chat(at: Place, args: readonly string[], piped?: string) {
  const { io, out, err } = sinks();
  const code = await chatCommand(args, {
    ...io,
    ...(piped === undefined
      ? {}
      : {
          stdin: (async function* () {
            yield piped;
          })(),
        }),
    isTty: false,
    color: false,
    env: at.env,
    workspace: at.workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
  });
  return { code, out: out(), err: err() };
}

async function signOut(at: Place, ...args: string[]) {
  const { io, out, err } = sinks();
  const code = await authCommand(["logout", ...args], {
    ...io,
    env: at.env,
    workspaceRoot: at.workspace,
    isTty: false,
  });
  return { code, out: out(), err: err() };
}

const yes = (at: Place) => expect(rememberEnvKey(at.env, "OPENAI_API_KEY")).toBe(true);

describe("a script after the yes to a key variable", () => {
  it("is answered by that provider with a prompt argument, --json and piped input; stderr says with which key", async () => {
    const at = place();
    yes(at);
    for (const run of [
      await chat(at, ["hello"]),
      await chat(at, ["--json", "hello"]),
      await chat(at, [], "hello\n"),
    ]) {
      expect(run.code, run.out + run.err).toBe(0);
      expect(run.out).toContain("a real answer");
      expect(run.err).toMatch(/^omega: Using OpenAI \(\S+\) with the key in OPENAI_API_KEY\.$/mu);
      expect(run.out).not.toContain("Using OpenAI");
      expect(run.out + run.err).not.toContain("fake-env-key");
    }
    expect(new Set(sent)).toEqual(new Set(["Bearer fake-env-key"]));
  });

  it("never uses the key without a yes, after a no, or after a yes to another variable or in another home", async () => {
    const no = place();
    refuseEnvKey(no.env, "OPENAI_API_KEY");
    const other = place();
    rememberEnvKey(other.env, "GROQ_API_KEY");
    const profile = place();
    yes(profile);
    createProfile({ name: "work", env: profile.env });
    profile.env["OMEGA_PROFILE"] = "work";
    for (const at of [place(), no, other, profile]) {
      const run = await chat(at, ["hello"]);
      expect(run.code).toBe(1);
      expect(run.err).toContain("No backend was selected");
      expect((await chat(at, [], "hello\n")).out).not.toContain("a real answer");
    }
    expect(sent).toEqual([]);
  });

  it("the yes comes after a flag, a saved provider and a company rule", async () => {
    const at = place({ DEEPSEEK_API_KEY: "fake-deepseek" });
    yes(at);
    expect((await chat(at, ["--backend", "echo", "hello"])).out).toContain("hello");
    expect((await chat(at, ["--backend=echo", "hello"])).out).toContain("hello");
    const rules = path.join(at.home, "rules.json");
    writeFileSync(rules, JSON.stringify({ auth: { allowedProviders: ["anthropic"] } }));
    setManagedSettingsSystemPathForTests(rules);
    const refused = await chat(at, ["hello"]);
    expect(refused.code).not.toBe(0);
    expect(refused.out + refused.err).toContain("not permitted");
    expect(sent).toEqual([]);

    setManagedSettingsSystemPathForTests(undefined);
    await new OmegaConnectStore({ dir: at.home }).setCredential({
      vendor: "groq",
      authMode: "apiKey",
      secret: new RedactedSecret("fake-groq", "test"),
      source: "manual",
    });
    const saved = await chat({ ...at, env: { ...at.env, GROQ_BASE_URL: baseUrl } }, [
      "--max-retries",
      "0",
      "hello",
    ]);
    expect(saved.err).toContain("Using Groq");
    expect(sent).not.toContain("Bearer fake-env-key");
  });
});

describe("a sign-out takes the yes back", () => {
  const LINE =
    "Your yes to the key in OPENAI_API_KEY is taken back: a chat that names no provider no longer uses it.\n";

  it("omega logout <provider>: with nothing saved, with a saved key, and in --json", async () => {
    const at = place();
    yes(at);
    expect(await signOut(at, "openai")).toEqual({ code: 0, out: LINE, err: "" });
    expect(readChatModelMemory(at.env)).toEqual({ envKeys: [], refusedEnvKeys: [] });
    expect((await chat(at, ["hello"])).code).toBe(1);
    expect((await signOut(at, "openai")).out).toBe(
      "No openai credential stored; nothing removed.\n",
    );

    yes(at);
    await new OmegaConnectStore({ dir: at.home }).setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("fake-saved", "test"),
      source: "manual",
    });
    expect((await signOut(at, "openai")).out).toMatch(
      /^Removed openai credential from .*\nYour yes to the key in OPENAI_API_KEY is taken back/u,
    );

    yes(at);
    expect(JSON.parse((await signOut(at, "openai", "--json")).out)).toMatchObject({
      ok: true,
      loggedOut: true,
      removed: ["openai"],
      envKeysNoLongerUsed: ["OPENAI_API_KEY"],
    });

    yes(at);
    expect(JSON.parse((await signOut(at, "--all", "--json")).out)).toMatchObject({
      ok: true,
      loggedOut: true,
      removed: ["openai"],
      envKeysNoLongerUsed: ["OPENAI_API_KEY"],
    });
    expect(sent).toEqual([]);
  });

  it("omega logout <provider> with a saved profile: the yes goes with the key it removed from the default home", async () => {
    const at = place();
    yes(at);
    const key = {
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("fake-saved", "test"),
      source: "manual",
    } as const;
    await new OmegaConnectStore({ dir: at.home }).setCredential(key);
    createProfile({ name: "work", env: at.env });
    setActiveProfile(at.env, "work");
    expect((await signOut(at, "openai")).out).toMatch(/^Removed openai .*\nYour yes to the key/u);
    const defaultHome = { ...at.env, OMEGA_PROFILE: "default" };
    expect(readChatModelMemory(defaultHome).envKeys).toEqual([]);
  });

  it("omega logout --all takes every yes back, with a saved profile in both homes; another provider keeps its yes", async () => {
    const at = place({ GROQ_API_KEY: "fake-groq" });
    yes(at);
    rememberEnvKey(at.env, "GROQ_API_KEY");
    refuseEnvKey(at.env, "MISTRAL_API_KEY");
    createProfile({ name: "work", env: at.env });
    await signOut(at, "openai");
    expect(readChatModelMemory(at.env)).toEqual({
      envKeys: ["GROQ_API_KEY"],
      refusedEnvKeys: ["MISTRAL_API_KEY"],
    });
    setActiveProfile(at.env, "work");
    yes(at);
    const all = await signOut(at, "--all");
    expect(all.code).toBe(0);
    expect(all.out).toContain("Your yes to the key in OPENAI_API_KEY and GROQ_API_KEY is taken");
    expect(all.out).not.toContain("nothing removed");
    expect(readChatModelMemory(at.env).envKeys).toEqual([]);
    expect(readChatModelMemory({ ...at.env, OMEGA_PROFILE: "default" }).envKeys).toEqual([]);
  });

  it("says that the yes still counts when the home can not be written", async () => {
    const at = place();
    yes(at);
    unwritable = true;
    const run = await signOut(at, "openai");
    expect(run.code).toBe(1);
    expect(run.err).toContain("Could not take back your yes to the key in OPENAI_API_KEY");
    expect(readChatModelMemory(at.env).envKeys).toEqual(["OPENAI_API_KEY"]);
  });
});
