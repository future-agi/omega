import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authCommand, loginCommand } from "./auth-command.js";
import { createProfile, setActiveProfile } from "./chat/profiles.js";
import { storedChatVendors } from "./chat/unnamed-model.js";
import { resolveConnectBackend } from "./connect/backend.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";
import { runDoctorCli } from "./doctor/doctor-command.js";
import { gatewayWhoamiCommand } from "./gateway-cli-commands.js";
import { OmegaProviderStore } from "./providers/provider-store.js";
import { providersCommand } from "./providers/providers-command.js";
import { setupCommand } from "./setup-command.js";
import { runFastAuthStatus } from "./startup-fast-path.js";

const folders: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const KEY = (name: string): string => ["sk", "made", "up", name, "0123456789abcdef"].join("-");
type Vendor = "openai" | "groq";

/** A main home and the home of the profile "work", which `omega profiles use work` saved unless `saved` is false. */
function twoHomes(saved = true) {
  const base = mkdtempSync(path.join(tmpdir(), "omega-shell-"));
  folders.push(base);
  const env: NodeJS.ProcessEnv = {
    HOME: base,
    OMEGA_HOME: base,
    OMEGA_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
  };
  createProfile({ name: "work", env });
  if (saved) setActiveProfile(env, "work");
  const work = path.join(base, "profiles", "work");
  const save = (home: string, name: string, vendor: Vendor = "openai") =>
    new OmegaConnectStore({ dir: home }).setCredential({
      vendor,
      authMode: "apiKey",
      secret: new RedactedSecret(KEY(name)),
    });
  const keyIn = async (home: string, vendor: Vendor = "openai") =>
    (await new OmegaConnectStore({ dir: home }).load()).credentials[vendor]?.secret.reveal();
  const config = (home: string): { chat?: { backend?: string }; backend?: string } | undefined =>
    existsSync(path.join(home, "config.json"))
      ? JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"))
      : undefined;
  return { env, base, work, save, keyIn, config };
}

/** What a command wrote, with every request answered as an accepted key. */
function terminal(env: NodeJS.ProcessEnv) {
  let out = "";
  let err = "";
  const sent: string[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    sent.push((headers.get("authorization") ?? "").replace("Bearer ", ""));
    return new Response(JSON.stringify({ data: [] }), {
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  const io = {
    env,
    fetch,
    isTty: false,
    workspaceRoot: path.join(env.HOME ?? "", "project"),
    stdout: { write: (text: string) => ((out += text), true) },
    stderr: { write: (text: string) => ((err += text), true) },
  };
  return { io, sent, out: () => out, err: () => err };
}

const login = (env: NodeJS.ProcessEnv, name: string) => {
  const shell = terminal(env);
  return loginCommand(["openai", "--api-key", "--key", KEY(name)], shell.io).then((code) => ({
    code,
    ...shell,
  }));
};
const signOut = (env: NodeJS.ProcessEnv, ...args: string[]) => {
  const shell = terminal(env);
  return authCommand(["logout", ...args], shell.io).then((code) => ({ code, ...shell }));
};

/** The key that a chat with `--backend openai` or without a model sends, and none when it does not start. */
async function keyOfTheNextStart(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (!(await storedChatVendors(env)).has("openai")) return undefined;
  const { io, sent } = terminal(env);
  const resolved = await resolveConnectBackend({ vendor: "openai", env, fetch: io.fetch });
  if (!resolved.ok) return undefined;
  await resolved.provider
    .generate({ messages: [{ role: "user", content: "hi" }] } as never)
    .catch(() => undefined);
  return sent[0];
}

describe("the shell with a profile saved by `omega profiles use`", () => {
  it("omega login saves the key where the next chat reads it, and names the home on stderr", async () => {
    const homes = twoHomes();
    await homes.save(homes.base, "base");
    await homes.save(homes.work, "work");
    const { code, out, err } = await login(homes.env, "fresh");
    expect(code).toBe(0);
    expect(await homes.keyIn(homes.work)).toBe(KEY("fresh"));
    expect(await homes.keyIn(homes.base)).toBe(KEY("base"));
    expect(await keyOfTheNextStart(homes.env)).toBe(KEY("fresh"));
    expect(out()).toContain(path.join(homes.work, "connect.json"));
    expect(out()).not.toContain("profiles use");
    expect(err().match(/profiles use/gu)).toHaveLength(1);
    expect(err()).toContain(`${homes.work} of the profile "work"`);
  });

  it("omega login --reuse asks for no terms that were accepted before", async () => {
    const homes = twoHomes();
    const reuse = async () => {
      const shell = terminal(homes.env);
      const credential = {
        vendor: "openai" as const,
        authMode: "oauth" as const,
        secret: new RedactedSecret(KEY("codex")),
        source: "reuse" as const,
      };
      const readCodex = async () => ({ ok: true as const, credential, origin: "a made-up file" });
      return await authCommand(["login", "--openai", "--reuse"], { ...shell.io, readCodex });
    };
    expect(await reuse()).toBe(1);
    await new OmegaConnectStore({ dir: homes.base }).acknowledgeTos(
      "2026-01-02T03:04:05Z",
      "openai",
    );
    expect(await reuse()).toBe(0);
    expect(await homes.keyIn(homes.work)).toBe(KEY("codex"));
    expect(await homes.keyIn(homes.base)).toBeUndefined();
  });

  it("omega logout without a name lists what the profile has", async () => {
    const homes = twoHomes();
    await homes.save(homes.work, "work");
    const shell = terminal(homes.env);
    expect(await authCommand(["logout"], { ...shell.io, isTty: true })).toBe(2);
    expect(shell.err()).toContain("Stored credentials: openai.");
  });

  it("omega login keeps the default provider in the config that a chat reads", async () => {
    const homes = twoHomes();
    await login(homes.env, "fresh");
    expect(JSON.stringify(homes.config(homes.base))).toContain("openai");
    expect(homes.config(homes.work)).toBeUndefined();
  });

  it("a key that only the main home has: login says so, and the next start uses the new one", async () => {
    const homes = twoHomes();
    await homes.save(homes.base, "base");
    expect(await keyOfTheNextStart(homes.env)).toBeUndefined();
    await login(homes.env, "fresh");
    expect(await keyOfTheNextStart(homes.env)).toBe(KEY("fresh"));
  });

  it("omega logout openai deletes the key that a chat uses and keeps the default of the main home", async () => {
    const homes = twoHomes();
    await login(homes.env, "work");
    await homes.save(homes.work, "other", "groq");
    await homes.save(homes.base, "base");
    const before = homes.config(homes.base);
    const { code, out, err } = await signOut(homes.env, "openai");
    expect(code).toBe(0);
    expect(await homes.keyIn(homes.work)).toBeUndefined();
    expect(await homes.keyIn(homes.base)).toBe(KEY("base"));
    expect(homes.config(homes.base)).toEqual(before);
    expect(out()).toBe(
      `Removed openai credential from ${path.join(homes.work, "connect.json")}.\n`,
    );
    expect(err()).toContain(`A key for openai is still saved in the home ${homes.base}`);
  });

  it("omega logout openai never makes a provider the default that only the profile has a key for", async () => {
    const homes = twoHomes();
    await login(homes.env, "work");
    await homes.save(homes.work, "other", "groq");
    expect(JSON.stringify(homes.config(homes.base))).toContain("openai");
    expect((await signOut(homes.env, "openai")).code).toBe(0);
    expect(JSON.stringify(homes.config(homes.base) ?? {})).not.toMatch(/openai|groq/u);
    expect([...(await storedChatVendors(homes.env)).keys()]).toEqual(["groq"]);
  });

  it("omega logout openai deletes the key of the main home when the profile has none", async () => {
    const homes = twoHomes();
    await homes.save(homes.base, "base");
    const { code, err } = await signOut(homes.env, "openai");
    expect(code).toBe(0);
    expect(await homes.keyIn(homes.base)).toBeUndefined();
    expect(err()).toContain(`keys in the home ${homes.base}`);
  });

  it("omega logout --all deletes the keys of both homes", async () => {
    const homes = twoHomes();
    await homes.save(homes.base, "base");
    await homes.save(homes.base, "base", "groq");
    await homes.save(homes.work, "work");
    const { code, out } = await signOut(homes.env, "--all", "--json");
    expect(code).toBe(0);
    expect(JSON.parse(out())).toMatchObject({ ok: true, loggedOut: true });
    expect([...JSON.parse(out()).removed].sort()).toEqual(["groq", "openai"]);
    for (const home of [homes.base, homes.work]) {
      expect(await homes.keyIn(home)).toBeUndefined();
      expect(await homes.keyIn(home, "groq")).toBeUndefined();
    }
  });

  it("status, whoami, doctor, setup and provider check read the home of the next start", async () => {
    const homes = twoHomes();
    await homes.save(homes.work, "work");
    await homes.save(homes.base, "base", "groq");
    const fast = terminal(homes.env);
    expect(runFastAuthStatus(["--json"], fast.io)).toBe(0);
    const report = JSON.parse(fast.out());
    expect(report.storePath).toBe(path.join(homes.work, "connect.json"));
    const openai = report.vendors.find((row: { vendor: string }) => row.vendor === "openai");
    expect(openai).toMatchObject({ configured: true, source: "store" });
    expect(fast.err()).toContain("of the profile");
    expect(fast.err()).toContain(`A key for groq is still saved in the home ${homes.base}`);

    const text = terminal(homes.env);
    expect(await authCommand(["status"], text.io)).toBe(0);
    expect(text.out()).toMatch(/ openai: apiKey \(/u);
    expect(text.err()).toContain(`A key for groq is still saved in the home ${homes.base}`);

    const who = terminal(homes.env);
    expect(await gatewayWhoamiCommand(["--json"], who.io)).toBe(0);
    expect(JSON.parse(who.out())).toMatchObject({
      storePath: path.join(homes.work, "connect.json"),
      providers: [{ vendor: "openai" }, { vendor: "groq" }],
    });
    expect(who.err()).toContain(`A key for groq is still saved in the home ${homes.base}`);

    const doctor = terminal(homes.env);
    await runDoctorCli(["--json"], { ...doctor.io, workspace: homes.base });
    expect(doctor.out()).toContain("key found: openai");
    expect(doctor.err()).toContain("of the profile");

    const setup = terminal(homes.env);
    expect(await setupCommand(["--json"], setup.io)).toBe(0);
    expect(JSON.parse(setup.out()).setupOnboarding.status).not.toBe("credential-required");

    const check = terminal(homes.env);
    vi.stubGlobal("fetch", check.io.fetch); // the check takes the global one
    const checked = await providersCommand(["check", "openai/api/gpt-4o-mini", "--live"], check.io);
    expect([checked, check.err()]).toEqual([0, ""]);
    expect(check.sent).toEqual([KEY("work")]);
    const list = terminal(homes.env);
    expect(await providersCommand(["list"], list.io)).toBe(0);
    expect(list.out()).toMatch(/openai/u);
    expect(list.out()).toMatch(/groq/u);
  });

  it("whoami still succeeds with a key that only the main home has, and names that home", async () => {
    const homes = twoHomes();
    const nobody = terminal(homes.env);
    expect(await gatewayWhoamiCommand([], nobody.io)).toBe(1);
    await homes.save(homes.base, "base");
    const who = terminal(homes.env);
    expect(await gatewayWhoamiCommand(["--json"], who.io)).toBe(0);
    expect(JSON.parse(who.out())).toMatchObject({
      storePath: path.join(homes.base, "connect.json"),
      providers: [{ vendor: "openai" }],
    });
    expect(who.err()).toContain(`A key for openai is still saved in the home ${homes.base}`);
  });

  it("status names also a key file and an added account of the main home", async () => {
    const homes = twoHomes();
    writeFileSync(path.join(homes.base, "openai.key"), KEY("file"), { mode: 0o600 });
    await new OmegaProviderStore({ dir: homes.base }).addAccount({
      providerId: "groq",
      label: "groq key",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(KEY("added")) },
    });
    const status = terminal(homes.env);
    expect(runFastAuthStatus([], status.io)).toBe(0);
    expect(status.err()).toMatch(/A key for [^.]*groq[^.]* is still saved in the home/u);
    expect(status.err()).toMatch(/A key for [^.]*openai[^.]* is still saved in the home/u);
  });

  it("omega provider add saves the account where the next chat reads it, and names the home", async () => {
    const homes = twoHomes();
    const inMain = await new OmegaProviderStore({ dir: homes.base }).addAccount({
      providerId: "openai",
      label: "main",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(KEY("main")) },
    });
    const run = async (...args: string[]) => {
      const shell = terminal(homes.env);
      return { code: await providersCommand(args, shell.io), out: shell.out(), err: shell.err() };
    };
    const listed = async () => JSON.parse((await run("list", "--json")).out);
    expect((await listed()).defaults).toEqual({ openai: inMain.id });

    const added = await run("add", "openai", "--key", KEY("added"));
    expect(added.code).toBe(0);
    expect(added.err).toContain(`omega: keys in the home ${homes.work} of the profile "work"`);
    const [account] = (await new OmegaProviderStore({ dir: homes.work }).list()).accounts;
    expect((await new OmegaProviderStore({ dir: homes.base }).list()).accounts).toHaveLength(1);
    const view = await listed();
    expect(view.accounts.map((row: { id: string }) => row.id)).toEqual([account?.id, inMain.id]);
    expect(view.defaults).toEqual({ openai: account?.id });
    expect([...(await storedChatVendors(homes.env)).keys()]).toEqual(["openai"]);

    const there = `omega: Changed in the home ${homes.base}, not in the one of the profile "work".\n`;
    expect(await run("edit", inMain.id, "--label", "old")).toMatchObject({ code: 0, err: there });
    // The profile's chats go on with the profile's own key, so the command does not say that they changed.
    const kept = await run("default", "openai", inMain.id);
    expect(kept).toMatchObject({ code: 1, out: "" });
    expect(kept.err).toContain('The profile "work" has a key of its own for openai');
    expect((await listed()).defaults).toEqual({ openai: account?.id });
    expect(await run("remove", inMain.id)).toMatchObject({ code: 0, err: there });
    // The last account names no home, and says that none is left for the provider.
    const last = await run("remove", account!.id);
    expect(last.code).toBe(0);
    expect(last.err).toMatch(
      /^ {2}No stored openai account is left\.\n {2}To see which key a model uses now, /u,
    );
    expect((await listed()).accounts).toEqual([]);
  });

  it("omega provider default changes the main home's default while the profile has no key", async () => {
    const homes = twoHomes();
    const base = new OmegaProviderStore({ dir: homes.base });
    const ids: string[] = [];
    for (const label of ["one", "two"]) {
      const added = await base.addAccount({
        providerId: "openai",
        label,
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret(KEY(label)) },
      });
      ids.push(added.id);
    }
    const setDefault = async (env: NodeJS.ProcessEnv, id = "") => {
      const shell = terminal(env);
      const code = await providersCommand(["default", "openai", id], shell.io);
      return [code, shell.err(), (await base.list()).defaults.openai];
    };
    const there = `omega: Changed in the home ${homes.base}, not in the one of the profile "work".\n`;
    expect(await setDefault(homes.env, ids[1])).toEqual([0, there, ids[1]]);
    await homes.save(homes.work, "work");
    expect(await setDefault(homes.env, ids[0])).toMatchObject([
      1,
      /its chats use that one/u,
      ids[1],
    ]);
    expect(await setDefault({ ...homes.env, OMEGA_PROFILE: "default" }, ids[0])).toEqual([
      0,
      "",
      ids[0],
    ]);
  });

  it("omega logout names the main home as such when the key was there", async () => {
    const homes = twoHomes();
    await homes.save(homes.base, "base");
    const out = await signOut(homes.env, "openai");
    expect(out.code).toBe(0);
    expect(out.err()).toBe(
      `omega: keys in the home ${homes.base}, because the profile "work", which \`omega profiles use\` saved, has none for this provider.\n`,
    );
  });

  it("omega setup saves the key where the next chat reads it", async () => {
    const homes = twoHomes();
    await homes.save(homes.base, "base");
    const shell = terminal(homes.env);
    const code = await setupCommand(["--provider", "openai"], {
      ...shell.io,
      prompt: async () => KEY("fresh"),
    });
    expect(code).toBe(0);
    expect(await homes.keyIn(homes.work)).toBe(KEY("fresh"));
    expect(await homes.keyIn(homes.base)).toBe(KEY("base"));
    expect(homes.config(homes.work)).toBeUndefined();
  });
});

describe("the shell without a saved profile, or with OMEGA_PROFILE", () => {
  it.each([
    ["no profile is saved", false, undefined, "base"],
    ["OMEGA_PROFILE names the profile", false, "work", "work"],
    ["OMEGA_PROFILE names another one than the saved", true, "default", "base"],
  ] as const)("%s: the home of before, and no word on stderr", async (_, saved, named, home) => {
    const homes = twoHomes(saved);
    if (named !== undefined) homes.env.OMEGA_PROFILE = named;
    const other = home === "base" ? "work" : "base";
    await homes.save(homes[other], "other");
    const signedIn = await login(homes.env, "fresh");
    expect(signedIn.code).toBe(0);
    expect(signedIn.out()).toContain(path.join(homes[home], "connect.json"));
    expect(signedIn.err()).toBe("");
    expect(await homes.keyIn(homes[home])).toBe(KEY("fresh"));
    const fast = terminal(homes.env);
    runFastAuthStatus([], fast.io);
    expect(fast.err()).toBe("");
    const signedOut = await signOut(homes.env, "--all");
    expect(signedOut.code).toBe(0);
    expect(signedOut.err()).toBe("");
    expect(await homes.keyIn(homes[home])).toBeUndefined();
    expect(await homes.keyIn(homes[other])).toBe(KEY("other"));
  });
});
