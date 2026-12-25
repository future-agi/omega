import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { knownSecretValues } from "../../connect/known-secret-values.js";
import { OmegaConnectStore } from "../../connect/store.js";
import {
  connectStoreIdentity,
  readStoredSecretValues,
} from "../../connect/stored-secret-values.js";
import { keyHomeOf, keyHomes } from "../key-homes.js";
import { createProfile, setActiveProfile } from "../profiles.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiModelOption } from "./types.js";

const folders: string[] = [];
const running: Array<{ stop?: () => unknown }> = [];
afterEach(async () => {
  for (const controller of running.splice(0)) await controller.stop?.();
  vi.unstubAllGlobals();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const KEY = (name: string): string => ["sk", "made", "up", name, "0123456789abcdef"].join("-");

interface Homes {
  readonly base: string;
  readonly work: string;
  readonly env: NodeJS.ProcessEnv;
}

/** Two homes: the base home and the one of the profile "work", which `omega profiles use work` saved. */
function twoHomes(saved = true): Homes {
  const base = mkdtempSync(path.join(tmpdir(), "omega-key-home-"));
  folders.push(base);
  const env: NodeJS.ProcessEnv = {
    HOME: base,
    OMEGA_HOME: base,
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_TELEMETRY: "0",
  };
  createProfile({ name: "work", env });
  if (saved) setActiveProfile(env, "work");
  return { base, work: path.join(base, "profiles", "work"), env };
}

async function save(home: string, name: string, vendor: "openai" | "groq" = "openai") {
  await new OmegaConnectStore({ dir: home }).setCredential({
    vendor,
    authMode: "apiKey",
    secret: new RedactedSecret(KEY(name)),
  });
}

const forget = (home: string) => new OmegaConnectStore({ dir: home }).clearCredential("openai");

/** A chat whose requests end at a stub that notes the key of each one. `ask` gives the keys that one message sent. */
async function chat(homes: Homes, args = ["--backend", "openai", "--model", "gpt-4o-mini"]) {
  const keys: string[] = [];
  const said: string[] = [];
  let listed: readonly TuiModelOption[] = [];
  let turn = 0;
  const reply = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (/\/(?:chat\/completions|responses)/u.test(url)) {
      keys.push((headers.get("authorization") ?? "").replace("Bearer ", ""));
    }
    const text = `answer-${turn}.`;
    const events = url.includes("/responses")
      ? `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] } })}\n\n`
      : `data: ${JSON.stringify({ id: "c", model: "m", choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
    return new Response(events, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  vi.stubGlobal("fetch", reply); // a chat with --backend takes the global one at its start
  const workspaceRoot = path.join(homes.base, "project");
  mkdirSync(workspaceRoot, { recursive: true });
  const controller = createLiveTuiController({
    args: ["--no-society-auto", ...args],
    workspaceRoot,
    io: { env: homes.env, fetch: reply },
  });
  running.push(controller);
  await controller.start({
    onMessage: (message) => said.push(message.text),
    onStreamDelta: (text) => said.push(text),
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: (options) => {
      listed = options;
    },
    onExit: () => {},
  });
  const ask = async (): Promise<readonly string[]> => {
    turn += 1;
    keys.length = 0;
    const from = said.length;
    controller.submit(`question ${turn}`);
    await vi.waitFor(
      () => {
        const since = said.slice(from).join("");
        expect(since).toMatch(new RegExp(`answer-${turn}\\.|TUI-|signed out or removed`, "u"));
      },
      { timeout: 20_000 },
    );
    return [...new Set(keys)];
  };
  const row = (vendor: string) => listed.find((option) => option.vendor === vendor);
  return { controller, ask, said, row };
}

describe("a chat with a profile saved by `omega profiles use`", () => {
  it("answers with the key of the profile when only the profile has one", async () => {
    const homes = twoHomes();
    await save(homes.work, "work");
    const { ask } = await chat(homes);
    expect(await ask()).toEqual([KEY("work")]);
    expect(await ask()).toEqual([KEY("work")]);
  }, 60_000);

  it("keeps the key of the profile when the key of the other home changes or goes", async () => {
    const homes = twoHomes();
    await save(homes.base, "base");
    await save(homes.work, "work");
    const { ask } = await chat(homes);
    expect(await ask()).toEqual([KEY("work")]);
    await save(homes.base, "other");
    expect(await ask()).toEqual([KEY("work")]);
    await forget(homes.base);
    expect(await ask()).toEqual([KEY("work")]);
  }, 60_000);

  it("takes the new key of the profile, and stops when it is removed, also with a key in the other home", async () => {
    const homes = twoHomes();
    await save(homes.base, "base");
    await save(homes.work, "work");
    const { ask } = await chat(homes);
    expect(await ask()).toEqual([KEY("work")]);
    await save(homes.work, "fresh");
    expect(await ask()).toEqual([KEY("fresh")]);
    await forget(homes.work);
    expect(await ask()).toEqual([]);
  }, 60_000);

  it("is signed out of the key it used, not of a newer one that another chat saved in the profile", async () => {
    const homes = twoHomes();
    await save(homes.base, "base");
    const { controller, ask } = await chat(homes, ["--model", "openai/gpt-4o-mini"]);
    expect(await ask()).toEqual([KEY("base")]);
    await save(homes.work, "newer");
    expect(await ask()).toEqual([KEY("base")]);
    expect(controller.keyHomeInUse?.("openai")).toBe(homes.base);
    await forget(homes.base);
    await controller.invalidateCredentials?.(["openai"]);
    expect(await ask()).toEqual([]);
    expect(controller.keyHomeInUse?.("openai")).toBeUndefined();
    await vi.waitFor(async () => {
      const switched = await controller.switchModel?.("openai", "gpt-4o-mini");
      expect(switched).toEqual(expect.objectContaining({ ok: true, vendor: "openai" }));
    });
    expect(await ask()).toEqual([KEY("newer")]);
    expect(controller.keyHomeInUse?.("openai")).toBe(homes.work);
  }, 60_000);

  it.each([
    [["base"], 1],
    [["base", "work"], 0],
    [["work"], 0],
  ] as const)(
    "says once that the key is the one of the other home: %j has one",
    async (has, times) => {
      const homes = twoHomes();
      for (const home of has) await save(homes[home], home);
      const { ask, said, controller } = await chat(homes, ["--model", "openai/gpt-4o-mini"]);
      expect(await ask()).toEqual([KEY(has.includes("work" as never) ? "work" : "base")]);
      await vi.waitFor(async () => {
        expect(await controller.switchModel?.("openai", "gpt-4o")).toMatchObject({ ok: true });
      });
      const line = `This chat uses the openai key or sign-in in the home ${homes.base}, because the profile "work" has none. /login openai saves one for the profile.`;
      expect(said.filter((text) => text === line)).toHaveLength(times);
    },
    60_000,
  );

  it("does not name another home for a key of the environment", async () => {
    const homes = twoHomes();
    homes.env.OPENAI_API_KEY = KEY("env");
    await save(homes.base, "base");
    const { ask, said } = await chat(homes, ["--model", "openai/gpt-4o-mini"]);
    expect(await ask()).toEqual([KEY("env")]);
    expect(said.join("\n")).not.toContain("This chat uses the openai key");
  }, 60_000);

  it("answers after /model with a key that only the other home has", async () => {
    const homes = twoHomes();
    await save(homes.work, "work", "groq");
    await save(homes.base, "base");
    const { controller, ask } = await chat(homes, ["--backend", "groq"]);
    expect(await ask()).toEqual([KEY("work")]);
    await vi.waitFor(async () => {
      const switched = await controller.switchModel?.("openai", "gpt-4o-mini");
      expect(switched).toEqual(expect.objectContaining({ ok: true, vendor: "openai" }));
    });
    expect(await ask()).toEqual([KEY("base")]);
    expect(await ask()).toEqual([KEY("base")]);
  }, 60_000);

  it.each(["both homes", "only the profile", "only the other home"])(
    "answers with --model openai/... and a key in %s",
    async (where) => {
      const homes = twoHomes();
      if (where !== "only the profile") await save(homes.base, "base");
      if (where !== "only the other home") await save(homes.work, "work");
      const { ask } = await chat(homes, ["--model", "openai/gpt-4o-mini"]);
      const key = KEY(where === "only the other home" ? "base" : "work");
      expect(await ask()).toEqual([key]);
      expect(await ask()).toEqual([key]);
    },
    60_000,
  );

  it("answers with the key of the environment, with and without a saved one", async () => {
    const homes = twoHomes();
    homes.env.OPENAI_API_KEY = KEY("env");
    const { ask } = await chat(homes);
    expect(await ask()).toEqual([KEY("env")]);
    await save(homes.base, "base");
    expect(await ask()).toEqual([KEY("env")]);
  }, 60_000);

  it("keeps the key of the environment when the sign-in in the other home is renewed", async () => {
    const homes = twoHomes();
    homes.env.OPENAI_API_KEY = KEY("env");
    const signIn = (name: string) =>
      new OmegaConnectStore({ dir: homes.base }).setCredential({
        vendor: "openai",
        authMode: "oauth",
        secret: new RedactedSecret(KEY(name)),
        refreshToken: new RedactedSecret(KEY(`${name}-refresh`)),
        expiresAt: Date.now() + 3_600_000,
      });
    await signIn("signed-in");
    const { ask } = await chat(homes);
    expect(await ask()).toEqual([KEY("env")]);
    await signIn("renewed");
    expect(await ask()).toEqual([KEY("env")]);
    expect(await ask()).toEqual([KEY("env")]);
  }, 60_000);
});

describe("/login in a chat with a saved profile", () => {
  const keyIn = async (home: string, vendor: "openai" | "groq" = "openai") =>
    (await new OmegaConnectStore({ dir: home }).load()).credentials[vendor]?.secret.reveal();

  it("saves the key in the home of the profile, and this chat and the next one use it", async () => {
    const homes = twoHomes();
    await save(homes.base, "base");
    await save(homes.work, "work");
    const { controller, ask } = await chat(homes);
    expect(await ask()).toEqual([KEY("work")]);
    expect(await controller.loginApiKey?.("openai", KEY("fresh"))).toMatchObject({ ok: true });
    expect(await ask()).toEqual([KEY("fresh")]);
    expect([await keyIn(homes.base), await keyIn(homes.work)]).toEqual([KEY("base"), KEY("fresh")]);
    const next = await chat(homes, ["--model", "openai/gpt-4o-mini"]);
    expect(await next.ask()).toEqual([KEY("fresh")]);
  }, 60_000);

  it("answers with the new key without /model in a chat that ran on the key of the other home", async () => {
    const homes = twoHomes();
    await save(homes.base, "base");
    const { controller, ask } = await chat(homes, ["--model", "openai/gpt-4o-mini"]);
    expect(await ask()).toEqual([KEY("base")]);
    await controller.loginApiKey?.("openai", KEY("fresh"));
    expect(await ask()).toEqual([KEY("fresh")]);
    expect(await keyIn(homes.base)).toBe(KEY("base"));
  }, 60_000);

  it.each([true, false])(
    "names the key file that is left after /logout (saved profile: %s)",
    async (saved) => {
      const homes = twoHomes(saved);
      const home = saved ? homes.work : homes.base;
      await save(home, "stored");
      const file = path.join(home, "openai.key");
      writeFileSync(file, `${KEY("file")}\n`, { mode: 0o600 });
      const { controller, ask } = await chat(homes);
      expect(await ask()).toEqual([KEY("file")]);
      await forget(home);
      const { note } = (await controller.invalidateCredentials?.(["openai"])) ?? {};
      expect(note).toContain(
        `The key file ${file} is still there, so this chat goes on using its key for openai. Delete the file to stop that.`,
      );
      expect(note).not.toContain(KEY("file"));
      expect(await ask()).toEqual([KEY("file")]);
      rmSync(file);
      expect(await ask()).toEqual([]);
      expect((await controller.invalidateCredentials?.(["openai"]))?.note ?? "").not.toContain(
        "key file",
      );
    },
    60_000,
  );

  it("names the variable that the chat uses before the key file that is left after /logout", async () => {
    const homes = twoHomes();
    homes.env.OPENAI_API_KEY = KEY("env");
    const file = path.join(homes.work, "openai.key");
    writeFileSync(file, `${KEY("file")}\n`, { mode: 0o600 });
    const { controller, ask } = await chat(homes);
    expect(await ask()).toEqual([KEY("env")]);
    const { note } = (await controller.invalidateCredentials?.(["openai"])) ?? {};
    expect(note).toBe(
      `This chat still uses OPENAI_API_KEY from the environment; unset it and start omega again to stop that. The key file ${file} is still there too, and Omega uses its key for openai when OPENAI_API_KEY is not set. Delete the file to stop that.`,
    );
  }, 60_000);

  it("sends nothing after /login and then /logout, also with a key in the other home", async () => {
    const homes = twoHomes();
    await save(homes.base, "base");
    const { controller, ask } = await chat(homes, ["--model", "openai/gpt-4o-mini"]);
    expect(await ask()).toEqual([KEY("base")]);
    await controller.loginApiKey?.("openai", KEY("fresh"));
    expect(controller.keyHomeInUse?.("openai")).toBe(homes.work);
    await forget(homes.work);
    await controller.invalidateCredentials?.(["openai"]);
    expect(await ask()).toEqual([]);
  }, 60_000);

  it("lists a provider that got its first key as configured, and /model goes to it", async () => {
    const homes = twoHomes();
    await save(homes.work, "work", "groq");
    const { controller, ask, row } = await chat(homes, ["--backend", "groq"]);
    expect(await ask()).toEqual([KEY("work")]);
    expect(row("groq")).toMatchObject({ configured: true, via: "connect" });
    expect(row("openai")?.configured).toBe(false);
    await controller.loginApiKey?.("openai", KEY("fresh"));
    expect(row("openai")).toMatchObject({ configured: true, via: "connect" });
    await vi.waitFor(async () => {
      expect(await controller.switchModel?.("openai", "gpt-4o-mini")).toMatchObject({ ok: true });
    }); // refused while the first turn is still closing
    expect(await ask()).toEqual([KEY("fresh")]);
  }, 60_000);

  it("keeps saving in the home of the start after `omega profiles use` in another window", async () => {
    const homes = twoHomes();
    await save(homes.work, "work");
    const { controller, ask, row } = await chat(homes);
    setActiveProfile(homes.env, "default");
    await controller.loginApiKey?.("openai", KEY("fresh"));
    expect(row("openai")).toMatchObject({ configured: true, via: "connect" });
    expect(await controller.switchModel?.("openai", "gpt-4o-mini")).toMatchObject({ ok: true });
    expect(await ask()).toEqual([KEY("fresh")]);
    expect(await keyIn(homes.base)).toBeUndefined();
  }, 60_000);

  it("saves in the home that OMEGA_PROFILE names, whatever is saved", async () => {
    const homes = twoHomes();
    homes.env.OMEGA_PROFILE = "default";
    await save(homes.base, "base");
    await save(homes.work, "work");
    const { controller, ask } = await chat(homes);
    await controller.loginApiKey?.("openai", KEY("fresh"));
    expect(await ask()).toEqual([KEY("fresh")]);
    expect(await keyIn(homes.work)).toBe(KEY("work"));
  }, 60_000);
});

describe("the keys that Omega hides in its output", () => {
  it("are those of the saved profile and those of the other home", async () => {
    const homes = twoHomes();
    await save(homes.base, "base");
    await save(homes.work, "work");
    const both = [KEY("base"), KEY("work")];
    expect(await knownSecretValues(homes.env)).toEqual(expect.arrayContaining(both));
    expect([...readStoredSecretValues(homes.env).values].sort()).toEqual(both);
    const before = connectStoreIdentity(homes.env);
    await save(homes.work, "fresh");
    expect(connectStoreIdentity(homes.env)).not.toBe(before);
    expect(readStoredSecretValues(homes.env).values).toContain(KEY("fresh"));
    setActiveProfile(homes.env, "default");
    expect(readStoredSecretValues(homes.env).values).toEqual([KEY("base")]);
  });
});

describe("a chat without a saved profile", () => {
  it.each([undefined, "work"])(
    "uses the home of OMEGA_PROFILE %s",
    async (profile) => {
      const homes = twoHomes(false);
      if (profile !== undefined) homes.env.OMEGA_PROFILE = profile;
      await save(homes.base, "base");
      await save(homes.work, "work");
      const home = profile === undefined ? homes.base : homes.work;
      const { ask } = await chat(homes);
      expect(await ask()).toEqual([KEY(profile ?? "base")]);
      await save(home, "fresh");
      expect(await ask()).toEqual([KEY("fresh")]);
      await forget(home);
      expect(await ask()).toEqual([]);
    },
    60_000,
  );
});

describe("an open chat, and `omega profiles use` in another window", () => {
  it.each(["default", "work"])(
    "goes on with the key of %s",
    async (profile) => {
      const homes = twoHomes(profile === "work");
      await save(homes.base, "default");
      await save(homes.work, "work");
      const { ask } = await chat(homes);
      expect(await ask()).toEqual([KEY(profile)]);
      setActiveProfile(homes.env, profile === "work" ? "default" : "work");
      expect(await ask()).toEqual([KEY(profile)]);
      expect(await ask()).toEqual([KEY(profile)]);
    },
    60_000,
  );
});

describe("the home of a provider's key", () => {
  it("is the profile's, and the other one only when just that one has something", async () => {
    const homes = twoHomes();
    const homeOf = (vendor: string) => keyHomeOf(vendor, keyHomes(homes.env));
    expect(homeOf("openai")).toBe(homes.work);
    await save(homes.base, "base");
    expect(homeOf("openai")).toBe(homes.base);
    expect(homeOf("groq")).toBe(homes.work);
    mkdirSync(homes.work, { recursive: true });
    writeFileSync(path.join(homes.work, "openai-codex.key"), KEY("file"), { mode: 0o600 });
    expect(homeOf("openai")).toBe(homes.work);
    writeFileSync(path.join(homes.work, "connect.json"), "{ cut", { mode: 0o600 });
    expect(homeOf("groq")).toBe(homes.work);
    setActiveProfile(homes.env, "default");
    expect(homeOf("openai")).toBe(homes.base);
  });
});
