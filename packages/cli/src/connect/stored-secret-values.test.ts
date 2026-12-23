import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { valuesToMaskWhenSaving } from "../saved-text-masking.js";
import {
  connectStoreIdentity,
  readStoredSecretValues,
  savedSecretValues,
} from "./stored-secret-values.js";

const value = (name: string): string => `made-up-${name}-value-0001`;

describe("the saved credentials that masking knows", () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  const put = (name: string, content: unknown): void =>
    writeFileSync(
      path.join(dir, name),
      typeof content === "string" ? content : JSON.stringify(content),
      { mode: 0o600 },
    );
  const accounts = (secret: string): unknown => ({
    version: 2,
    accounts: [],
    defaults: {},
    secrets: {
      a: { kind: "api-key", secret },
      b: { kind: "oauth", access: value("access"), refresh: value("refresh") },
    },
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-stores-"));
    env = { OMEGA_HOME: dir };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("come from the connect store, provider accounts, sign-ins and key files", async () => {
    put("connect.json", {
      credentials: { openai: { secret: value("connect"), refreshToken: value("connect-refresh") } },
    });
    put("providers.json", accounts(value("account")));
    put("auth.json", {
      version: 1,
      accessToken: value("gateway"),
      providers: {
        openai: { accessToken: value("sign-in"), refreshToken: value("sign-in-refresh") },
      },
    });
    put("openrouter.key", `${value("key-file")}\n`);
    put("notes.txt", value("not-a-key-file"));
    const expected = [
      "connect",
      "connect-refresh",
      "account",
      "access",
      "refresh",
      "gateway",
      "sign-in",
      "sign-in-refresh",
      "key-file",
    ]
      .map(value)
      .sort();
    const found = readStoredSecretValues(env);
    expect(found.unreadable).toBe(false);
    expect([...found.values].sort()).toEqual(expected);
    expect(await valuesToMaskWhenSaving(env)).toEqual(expect.arrayContaining(expected));
  });

  it("come from the file OMEGA_PROVIDERS_FILE names, through a link as Omega reads it", () => {
    mkdirSync(path.join(dir, "elsewhere"));
    put("elsewhere/real.json", accounts(value("moved")));
    symlinkSync(path.join(dir, "elsewhere/real.json"), path.join(dir, "link.json"));
    expect(
      readStoredSecretValues({ ...env, OMEGA_PROVIDERS_FILE: path.join(dir, "link.json") }).values,
    ).toContain(value("moved"));
  });

  it("follow a file that is written again, and one that was replaced or removed stays known to saved text", async () => {
    put("providers.json", accounts(value("before")));
    expect(await valuesToMaskWhenSaving(env)).toContain(value("before"));
    const identity = connectStoreIdentity(env);
    put("providers.json", accounts(`${value("after")}-longer`));
    expect(connectStoreIdentity(env)).not.toBe(identity);
    expect(readStoredSecretValues(env).values).toContain(`${value("after")}-longer`);
    expect(readStoredSecretValues(env).values).not.toContain(value("before"));
    expect(await valuesToMaskWhenSaving(env)).toEqual(
      expect.arrayContaining([value("before"), `${value("after")}-longer`]),
    );
    rmSync(path.join(dir, "providers.json"));
    expect(readStoredSecretValues(env)).toEqual({ values: [], unreadable: false });
    expect(await valuesToMaskWhenSaving(env)).toContain(`${value("after")}-longer`);
  });

  it("a new key file is seen without a restart", () => {
    expect(readStoredSecretValues(env).values).toEqual([]);
    const identity = connectStoreIdentity(env);
    put("groq.key", value("late"));
    expect(connectStoreIdentity(env)).not.toBe(identity);
    expect(readStoredSecretValues(env).values).toEqual([value("late")]);
  });

  it.each(["providers.json", "auth.json"])(
    "a broken %s, which Omega takes no key from, does not hide other text",
    (name) => {
      put("connect.json", { credentials: { openai: { secret: value("connect") } } });
      put(name, "{ not json");
      expect(readStoredSecretValues(env)).toEqual({
        values: [value("connect")],
        unreadable: false,
      });
      put(name, { providers: "text", secrets: 3 });
      expect(readStoredSecretValues(env)).toEqual({
        values: [value("connect")],
        unreadable: false,
      });
    },
  );

  it("one damaged entry leaves the others", () => {
    put("providers.json", {
      secrets: {
        a: null,
        b: "text",
        c: { kind: "api-key", secret: 7 },
        d: { kind: "api-key", secret: value("intact") },
      },
    });
    expect(readStoredSecretValues(env)).toEqual({ values: [value("intact")], unreadable: false });
  });

  it("saved text also masks a value of 8 to 15 characters, printed output does not", () => {
    put("providers.json", {
      secrets: {
        a: { kind: "api-key", secret: "short-value" },
        b: { kind: "api-key", secret: "tiny" },
      },
    });
    expect(savedSecretValues(env)).toEqual(["short-value"]);
    expect(readStoredSecretValues(env).values).toEqual([]);
  });

  it("a store too large to take whole fails closed and is named", () => {
    put("providers.json", {
      ...(accounts(value("big")) as object),
      padding: "x".repeat(1024 * 1024),
    });
    expect(readStoredSecretValues(env)).toMatchObject({
      unreadable: true,
      reason: "larger than 1 MiB",
      store: "providers.json",
    });
  });

  it("there is none without a home to find them in", () => {
    expect(readStoredSecretValues({})).toEqual({ values: [], unreadable: false });
    expect(connectStoreIdentity({})).toBe("none");
  });
});
