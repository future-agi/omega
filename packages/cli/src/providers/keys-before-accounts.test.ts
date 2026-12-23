import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { builtinModelRegistry } from "@omega/core";
import { resolveConnectBackend } from "../connect/backend.js";
import { providerCredential } from "../connect/provider-credential.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { keysBeforeAccount } from "./keys-before-accounts.js";
import { OmegaProviderStore } from "./provider-store.js";
import { providersCommand } from "./providers-command.js";
import { resolveModelSelection } from "./resolve-selection.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const KEY = (name: string): string => ["sk", "made", "up", name, "0123456789abcdef"].join("-");
type Place = "variable" | "file" | "key" | "sign-in";

/** A home with two added OpenAI accounts, the first one the default, and another key in each of `places`. */
async function home(...places: readonly Place[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-keys-before-"));
  folders.push(dir);
  const env: NodeJS.ProcessEnv = { HOME: dir, OMEGA_HOME: dir, OMEGA_TELEMETRY: "0" };
  const store = new OmegaProviderStore({ dir });
  const add = async (label: string) =>
    (
      await store.addAccount({
        providerId: "openai",
        label,
        authMethod: "api-key",
        material: { kind: "api-key", secret: new RedactedSecret(KEY(label)) },
      })
    ).id;
  const [one, two] = [await add("one"), await add("two")];
  const file = path.join(dir, "openai.key");
  if (places.includes("variable")) env.OPENAI_API_KEY = KEY("variable");
  if (places.includes("file")) writeFileSync(file, `${KEY("file")}\n`, { mode: 0o600 });
  if (places.includes("key") || places.includes("sign-in"))
    await new OmegaConnectStore({ dir }).setCredential({
      vendor: "openai",
      authMode: places.includes("key") ? "apiKey" : "oauth",
      secret: new RedactedSecret(KEY("login")),
    });
  const run = async (...args: string[]) => {
    let [out, err] = ["", ""];
    const code = await providersCommand(args, {
      env,
      stdout: { write: (text: string) => (out += text) },
      stderr: { write: (text: string) => (err += text) },
    });
    expect(out + err).not.toMatch(/sk-made-up/u);
    return { code, out, err };
  };
  const stored = async () => (await store.list()).defaults.openai;
  return { dir, env, store, one, two, file, run, stored };
}

const ofFile = (file: string) => `the key file ${file}`;

describe("a key that a chat takes before an added account", () => {
  it.each<{ places: Place[]; named: string; other: string }>([
    { places: [], named: "account", other: "account" },
    { places: ["key"], named: "account", other: "login" },
    { places: ["sign-in"], named: "account", other: "login" },
    { places: ["file"], named: "file", other: "file" },
    { places: ["file", "key"], named: "file", other: "file" },
    { places: ["file", "sign-in"], named: "file", other: "login" },
    { places: ["variable"], named: "variable", other: "variable" },
    { places: ["variable", "file", "key"], named: "variable", other: "variable" },
    { places: ["variable", "sign-in"], named: "variable", other: "login" },
  ])("is the one that a request sends: $places", async ({ places, named, other }) => {
    const { env, store, one } = await home(...places);
    const registry = builtinModelRegistry();
    const before = await keysBeforeAccount({ account: (await store.account(one))!, registry, env });
    expect([before.named[0]?.source ?? "account", before.other[0]?.source ?? "account"]).toEqual([
      named,
      other,
    ]);

    const byName = await resolveModelSelection({
      selection: { ref: { providerId: "openai", endpointId: "api", modelId: "gpt-4o-mini" } },
      registry,
      env,
    });
    const source = { account: "account", env: "variable", "key-file": "file", keyless: "none" };
    expect(byName.ok && source[byName.credentialSource]).toBe(named);
    if (named === "account") expect(byName).toMatchObject({ account: { id: one } });

    const byVendor = await resolveConnectBackend({ vendor: "openai", env });
    const used = byVendor.ok ? providerCredential(byVendor.provider) : undefined;
    const place = { accounts: "account", connect: "login", env: "variable", "key-file": "file" };
    expect(place[used?.place as keyof typeof place]).toBe(other);
  });

  it("`default` changes nothing and exits 1 while a key file comes first", async () => {
    const { run, stored, one, two, file } = await home("file");
    expect(await run("default", "openai", two)).toEqual({
      code: 1,
      out: "",
      err: `Chats use ${ofFile(file)} for openai, before any account. The default was not changed. To use the account, delete ${file}.\n`,
    });
    expect(await stored()).toBe(one);
    const { out } = await run("list");
    expect(out).toContain(`Chats use ${ofFile(file)} for openai, before any account.\n`);
    expect(out).not.toMatch(/^ {2}\* /mu);
    rmSync(file);
    expect((await run("default", "openai", two)).code).toBe(0);
    expect(await stored()).toBe(two);
  });

  it("`default` says which chats go on with the key of `omega login`", async () => {
    const { run, stored, two, dir } = await home("key");
    const which = `\`omega chat --model openai/<model>\` uses ${two}. Every other chat uses the key that \`omega login\` saved in ${dir} for openai.`;
    expect(await run("default", "openai", two)).toEqual({
      code: 0,
      out: `openai now defaults to ${two}.\n`,
      err: `omega: ${which} To use the account's key in every chat, save that key with \`omega login openai\`; it replaces the saved key.\n`,
    });
    expect(await stored()).toBe(two);
    expect((await run("list")).out).toContain(`${which}\n`);
  });

  it("`default` names every step when several keys come first", async () => {
    const { run, stored, one, two, file } = await home("variable", "file", "key");
    expect(await run("default", "openai", two)).toEqual({
      code: 1,
      out: "",
      err: `Chats use OPENAI_API_KEY from the environment for openai, before any account. The default was not changed. To use the account, unset OPENAI_API_KEY and delete ${file}. To use the account's key in every chat, save that key with \`omega login openai\`; it replaces the saved key.\n`,
    });
    expect(await stored()).toBe(one);
  });

  it("`default` names the variable that is set, and nothing when no other key is there", async () => {
    const set = await home("variable");
    expect(await set.run("default", "openai", set.two)).toMatchObject({
      code: 0,
      err: "omega: Chats use OPENAI_API_KEY from the environment for openai, before any account. To use the account, unset OPENAI_API_KEY.\n",
    });
    expect(await set.stored()).toBe(set.two);
    const plain = await home();
    expect(await plain.run("default", "openai", plain.two)).toMatchObject({ code: 0, err: "" });
    expect((await plain.run("list")).out).toMatch(new RegExp(`^ {2}\\* ${plain.two} `, "mu"));
  });

  it("`add` says it for an account that becomes the default", async () => {
    const { run, file } = await home("file");
    const first = `omega: Chats use ${ofFile(file)} for openai`;
    expect((await run("add", "openai", "--key", KEY("three"))).err).not.toContain(first);
    expect((await run("add", "openai", "--default", "--key", KEY("four"))).err).toContain(first);
  });
});
