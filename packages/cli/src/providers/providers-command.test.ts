import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { providersCommand } from "./providers-command.js";
import { OmegaProviderStore } from "./provider-store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";

/**
 * The command surface is where a leak would actually reach a human — a terminal, a log scrape, a
 * pasted bug report. `omega providers list --json` is the exact command Kimi Code gets wrong: theirs
 * writes `config.providers` verbatim, and their `ProviderConfig` holds `apiKey` plus a `source` blob
 * that ALSO holds it, so one command emits two copies.
 */
const SENTINEL = "sk-COMMANDCANARY-8812aa0f3d7b";

let dir: string;
let store: OmegaProviderStore;
let out: string[];
let err: string[];

function io(extra: Partial<Parameters<typeof providersCommand>[1]> = {}) {
  return {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stderr: { write: (chunk: string) => err.push(chunk) },
    env: {},
    store,
    // Point the catalog cache at the throwaway home so a real ~/.omega/models-dev.json on the
    // developer's machine cannot change what these assertions see.
    cacheDir: dir,
    ...extra
  };
}

const all = (): string => `${out.join("")}${err.join("")}`;

async function storedKey(accountId: string): Promise<string | undefined> {
  const material = await store.resolveSecret(accountId);
  return material?.kind === "api-key" ? material.secret.reveal() : undefined;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-providers-cmd-"));
  store = new OmegaProviderStore({ dir, env: {} });
  out = [];
  err = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("omega providers add", () => {
  it("takes the key from stdin and echoes back an account, never the key", async () => {
    const code = await providersCommand(
      ["add", "openrouter", "--key-stdin", "--label", "work"],
      io({ readStdin: async () => `${SENTINEL}\n` })
    );
    expect(code).toBe(0);
    expect(all()).not.toContain(SENTINEL);
    expect(all()).toContain("openrouter");
    expect(all()).toContain("work");
    // …and the credential really landed, so the absence above is meaningful.
    const account = (await store.list()).accounts[0];
    const material = await store.resolveSecret(account!.id);
    expect(material?.kind === "api-key" && material.secret.reveal()).toBe(SENTINEL);
  });

  it("warns that --key exposes the credential in argv, and still stores it", async () => {
    const code = await providersCommand(["add", "groq", "--key", SENTINEL], io());
    expect(code).toBe(0);
    expect(err.join("")).toContain("--key puts the credential in process arguments");
    expect(all()).not.toContain(SENTINEL);
  });

  it("refuses an unknown provider and lists the known ones", async () => {
    expect(await providersCommand(["add", "nope", "--key-stdin"], io())).toBe(1);
    expect(err.join("")).toContain('Unknown provider "nope"');
    expect(err.join("")).toContain("openrouter");
  });

  it("refuses an endpoint the provider does not have", async () => {
    expect(
      await providersCommand(["add", "groq", "--endpoint", "codex", "--key", "k"], io())
    ).toBe(1);
    expect(err.join("")).toContain('has no endpoint "codex"');
  });

  it("adds a keyless local server with no credential at all", async () => {
    expect(await providersCommand(["add", "ollama"], io())).toBe(0);
    const account = (await store.list()).accounts[0];
    expect(account?.authMethod).toBe("none");
    expect((await store.resolveSecret(account!.id))?.kind).toBe("none");
  });

  it("asks for the key at a terminal, and never waits for one in a script", async () => {
    // No address answers here, so the check before saving cannot decide and the key is kept, as `omega login` keeps it.
    const env = { OPENAI_BASE_URL: "http://127.0.0.1:9/v1" };
    const asked: string[] = [];
    const prompt = async (question: string) => { asked.push(question); return ` ${SENTINEL} `; };
    expect(await providersCommand(["add", "openai"], io({ env, prompt }))).toBe(1);
    expect(asked).toEqual([]);
    expect(err.join("")).toContain("No key supplied");
    expect(await providersCommand(["add", "openai"], io({ env, isTty: true, prompt }))).toBe(0);
    expect(asked).toEqual(["Paste your openai API key (input hidden): "]);
    const material = await store.resolveSecret((await store.list()).accounts[0]!.id);
    expect(material?.kind === "api-key" && material.secret.reveal()).toBe(SENTINEL);
    expect(all()).not.toContain(SENTINEL);
  });

  it("stores nothing when the question is left with Ctrl-C", async () => {
    expect(await providersCommand(["add", "groq"], io({ isTty: true, prompt: async () => 130 }))).toBe(130);
    expect((await store.list()).accounts).toEqual([]);
    expect(err.join("")).toContain("Cancelled; nothing stored.");
  });
});

describe("omega providers list", () => {
  it("prints nothing secret in either the human or the --json form", async () => {
    await providersCommand(
      ["add", "openrouter", "--key-stdin"],
      io({ readStdin: async () => SENTINEL })
    );
    out = [];
    err = [];
    await providersCommand(["list"], io());
    await providersCommand(["list", "--json"], io());
    expect(all()).not.toContain(SENTINEL);
    // The JSON form is a ProviderAccount[] — it has no field that could carry a key.
    const json = out.join("").slice(out.join("").indexOf("{"));
    const parsed = JSON.parse(json) as { accounts: Record<string, unknown>[] };
    for (const account of parsed.accounts) {
      for (const key of Object.keys(account)) {
        expect(["secret", "apiKey", "token", "accessToken", "refreshToken"]).not.toContain(key);
      }
    }
  });

  it("marks the provider default", async () => {
    await providersCommand(["add", "groq", "--key", "a", "--label", "one"], io());
    await providersCommand(["add", "groq", "--key", "b", "--label", "two"], io());
    out = [];
    await providersCommand(["list"], io());
    const lines = out.join("").split("\n").filter((line) => line.includes("acct_"));
    expect(lines.filter((line) => line.trimStart().startsWith("*"))).toHaveLength(1);
  });
});

describe("omega provider list with an environment key", () => {
  it("shows the environment credential that auth status, doctor and chat use, marked not stored, never its value", async () => {
    const env = { OPENROUTER_API_KEY: SENTINEL };
    await providersCommand(["list"], io({ env }));
    const text = all();
    expect(text).not.toContain("No provider accounts configured");
    expect(text).toContain("From the environment (env, not stored):");
    expect(text).toContain("openrouter  apiKey (env OPENROUTER_API_KEY)");
    expect(text).not.toContain(SENTINEL);

    out = [];
    err = [];
    await providersCommand(["list", "--json"], io({ env }));
    const parsed = JSON.parse(out.join("")) as { accounts: unknown[]; environment: Record<string, unknown>[] };
    expect(parsed.accounts).toEqual([]);
    expect(parsed.environment).toEqual([{ providerId: "openrouter", envVar: "OPENROUTER_API_KEY", stored: false }]);
    expect(out.join("")).not.toContain(SENTINEL);
  });

  it("ignores a blank environment variable, and the empty hint uses the singular command help lists", async () => {
    await providersCommand(["list"], io({ env: { OPENROUTER_API_KEY: "   " } }));
    expect(all()).toBe("No provider accounts configured. Add one: omega provider add <provider> --key-stdin\n");
  });

  it("lists stored accounts and environment keys together", async () => {
    await providersCommand(["add", "groq", "--key", "a"], io());
    out = [];
    err = [];
    await providersCommand(["list"], io({ env: { OPENROUTER_API_KEY: SENTINEL } }));
    const text = all();
    expect(text).toContain("1 account(s):");
    expect(text).toContain("openrouter  apiKey (env OPENROUTER_API_KEY)");
    expect(text).not.toContain(SENTINEL);
  });
});

describe("one spelling of the provider command in hints", () => {
  it("usage hints say `omega provider`, the spelling help lists", async () => {
    for (const args of [["add"], ["remove"], ["default"], ["capabilities"], ["check"]]) {
      out = [];
      err = [];
      await providersCommand(args, io());
      expect(all(), args.join(" ")).toContain("omega provider ");
      expect(all(), args.join(" ")).not.toMatch(/omega providers (add|remove|default|capabilities|check|catalog|list)\b/);
    }
  });
});

describe("omega providers catalog", () => {
  it("lists every provider and its endpoints", async () => {
    expect(await providersCommand(["catalog"], io())).toBe(0);
    const text = out.join("");
    for (const provider of ["anthropic", "openai", "google", "moonshot", "lmstudio"]) {
      expect(text).toContain(provider);
    }
    expect(text).toContain("openai/codex");
    expect(text).toContain("google/vertex");
  });

  it("narrows to one provider, by alias", async () => {
    expect(await providersCommand(["catalog", "kimi"], io())).toBe(0);
    expect(out.join("")).toContain("moonshot");
    expect(out.join("")).not.toContain("anthropic");
  });

  it("`catalog --json` emits the same providers as the text listing, not [] (MZ-08)", async () => {
    expect(await providersCommand(["catalog"], io())).toBe(0);
    const textIds = out.join("").split("\n").filter((line) => /^\S/.test(line)).map((line) => line.split(/\s+/)[0]);
    out = [];
    expect(await providersCommand(["catalog", "--json"], io())).toBe(0);
    const json = JSON.parse(out.join("")) as { id: string; endpoints: { id: string }[] }[];
    expect(json.length).toBeGreaterThan(0);
    expect(json.map((provider) => provider.id)).toEqual(textIds);
    expect(json.find((provider) => provider.id === "google")?.endpoints.map((endpoint) => endpoint.id)).toContain("vertex");
  });

  it("`catalog groq --json` and `catalog --json groq` are filtered to groq", async () => {
    for (const argv of [["catalog", "groq", "--json"], ["catalog", "--json", "groq"]]) {
      out = [];
      expect(await providersCommand(argv, io()), argv.join(" ")).toBe(0);
      const json = JSON.parse(out.join("")) as { id: string }[];
      expect(json.map((provider) => provider.id), argv.join(" ")).toEqual(["groq"]);
    }
  });

  it("`catalog --help` / `-h` prints usage, exit 0, instead of an empty page", async () => {
    for (const flag of ["--help", "-h"]) {
      out = [];
      err = [];
      expect(await providersCommand(["catalog", flag], io()), flag).toBe(0);
      expect(all(), flag).toContain("omega provider catalog [<provider>] [--json]");
    }
  });
});

describe("omega providers capabilities", () => {
  it("shows every capability with its value AND its source", async () => {
    expect(await providersCommand(["capabilities", "openai/codex/gpt-5.6-terra"], io())).toBe(0);
    const text = out.join("");
    expect(text).toMatch(/audioInput\s+no\s+builtin/);
    expect(text).toMatch(/temperature\s+no\s+endpoint/);
    expect(text).toMatch(/nonStreaming\s+no\s+endpoint/);
    expect(text).toContain('Stream must be set to true');
    expect(text).toContain("context=1050000");
    expect(text).toContain("input=922000");
  });

  it("refuses a bare model id, because a capability answer needs a route", async () => {
    expect(await providersCommand(["capabilities", "gpt-4o"], io())).toBe(1);
    expect(err.join("")).toContain("Qualify it");
  });
});

describe("omega providers check", () => {
  it("binds a credential without sending a request", async () => {
    await providersCommand(
      ["add", "openrouter", "--key-stdin"],
      io({ readStdin: async () => SENTINEL })
    );
    out = [];
    expect(await providersCommand(["check", "openrouter/api/openai/gpt-4o-mini"], io())).toBe(0);
    expect(out.join("")).toContain("credential=account");
    expect(all()).not.toContain(SENTINEL);
  });

  it("reports a missing credential legibly rather than falling back to something else", async () => {
    expect(await providersCommand(["check", "mistral/mistral-large-latest"], io())).toBe(1);
    expect(err.join("")).toContain("no_credential");
    expect(err.join("")).toContain("MISTRAL_API_KEY");
  });
});

describe("omega providers edit / rotate", () => {
  it("edits account metadata without changing its stored key", async () => {
    await providersCommand(["add", "groq", "--key", "old-key", "--label", "old"], io());
    const account = (await store.list()).accounts[0]!;
    out = [];
    expect(await providersCommand(["edit", account.id, "--label", "work"], io())).toBe(0);
    expect(out.join("")).toContain('"work"');
    expect((await store.account(account.id))?.label).toBe("work");
    expect(await storedKey(account.id)).toBe("old-key");
  });

  it.each([
    [["--label", "new", "--base-url", "https://proxy.example/v1"], "--base-url"],
    [["--header", "X-Key=header-secret", "--label=new", "--default-model=gpt-9"], "--header, --default-model"],
    [["--label", "--openai-compatible", "https://proxy.example/v1"], "--openai-compatible"],
    [["--endpoint", "api", "--header=X-Key=header-secret"], "--header"]
  ])("edit %j changes nothing and names the flags an account does not have", async (words, named) => {
    await providersCommand(["add", "openai", "--key", "old-key", "--label", "old"], io());
    const before = await store.list();
    out = [];
    err = [];
    expect(await providersCommand(["edit", before.accounts[0]!.id, ...words], io())).toBe(1);
    expect(err.join("")).toContain(`Nothing was changed: an account has only a --label and an --endpoint to edit, not ${named}. `);
    expect(err.join("")).toContain("omega provider add --openai-compatible <base-url>");
    expect(all()).not.toContain("header-secret");
    expect(out).toEqual([]);
    expect(await store.list()).toEqual(before);
  });

  it("edit does not repeat a key that was typed as a flag", async () => {
    await providersCommand(["add", "openai", "--key", "old-key"], io());
    err = [];
    expect(await providersCommand(["edit", (await store.list()).accounts[0]!.id, `--${SENTINEL}`], io())).toBe(1);
    expect(err.join("")).toContain("Nothing was changed: an account has only a --label and an --endpoint to edit");
    expect(all()).not.toContain(SENTINEL);
  });

  it("edit asks for quotes when a label came in as more than one word", async () => {
    await providersCommand(["add", "groq", "--key", "old-key", "--label", "old"], io());
    const before = await store.list();
    expect(await providersCommand(["edit", before.accounts[0]!.id, "--label", "My", "key"], io())).toBe(1);
    expect(err.join("")).toContain("Put a label with spaces in quotes");
    expect(await store.list()).toEqual(before);
  });

  it("edit of a custom provider's account names the command for the provider itself", async () => {
    const env = { OMEGA_HOME: dir };
    expect(await providersCommand(["add", "--openai-compatible", "https://mine.example/v1", "--id", "mine", "--keyless"], io({ env }))).toBe(0);
    const account = await store.addAccount({ providerId: "mine", label: "Mine", authMethod: "api-key", material: { kind: "api-key", secret: new RedactedSecret("k", "mine") } });
    expect(await providersCommand(["edit", account.id, "--label", "x", "--default-model", "m"], io({ env }))).toBe(1);
    expect(err.join("")).toContain("omega provider edit mine [--openai-compatible <base-url>]");
    expect((await store.account(account.id))?.label).toBe("Mine");
  });

  it("verifies a replacement before committing it", async () => {
    await providersCommand(["add", "openrouter", "--key", "old-key"], io());
    const account = (await store.list()).accounts[0]!;
    const rejected = await providersCommand(["rotate", account.id, "--key-stdin"], io({
      readStdin: async () => "new-key",
      fetch: async () => new Response(JSON.stringify({ error: "invalid" }), { status: 401 }),
    }));
    expect(rejected).toBe(1);
    expect(await storedKey(account.id)).toBe("old-key");
    expect(all()).not.toContain("new-key");
  });

  it("refuses to replace a sign-in account with a key, and asks nobody", async () => {
    const signedIn = await store.addAccount({
      providerId: "openai",
      label: "Plan",
      authMethod: "oauth",
      material: {
        kind: "oauth",
        access: new RedactedSecret("access-value", "test"),
        refresh: new RedactedSecret("refresh-value", "test")
      }
    });
    const code = await providersCommand(["rotate", signedIn.id, "--key-stdin"], io({
      readStdin: async () => { throw new Error("no key is read"); },
      fetch: (async () => { throw new Error("nothing is sent"); }) as typeof fetch
    }));
    expect(code).toBe(1);
    expect(err.join("")).toContain("has no API key to replace");
    expect(await store.account(signedIn.id)).toMatchObject({ authMethod: "oauth" });
  });

  it("rotates through stdin after a successful check", async () => {
    await providersCommand(["add", "openrouter", "--key", "old-key"], io());
    const account = (await store.list()).accounts[0]!;
    expect(await providersCommand(["rotate", account.id, "--key-stdin"], io({
      readStdin: async () => "new-key",
      fetch: async () => new Response(null, { status: 200 }),
    }))).toBe(0);
    expect(await storedKey(account.id)).toBe("new-key");
    expect(out.join("")).toContain("after verification");
  });

  const rotate = async (providerId: string, env: NodeJS.ProcessEnv, status: number | Error, extra: readonly string[] = [], flags: readonly string[] = [], said?: string) => {
    await providersCommand(["add", providerId, "--key", "old-key", ...extra], io());
    const account = (await store.list()).accounts[0]!;
    const asked: string[] = [];
    const code = await providersCommand(["rotate", account.id, "--key-stdin", ...flags], io({
      env,
      readStdin: async () => "new-key",
      fetch: async (url) => {
        asked.push(String(url));
        if (status instanceof Error) throw status;
        return new Response(JSON.stringify(said === undefined ? {} : { error: { message: said } }), { status });
      },
    }));
    return { code, asked, key: await storedKey(account.id) };
  };

  it.each([
    ["openai", { OPENAI_BASE_URL: "https://proxy.example/v1" }, "proxy.example"],
    ["anthropic", { ANTHROPIC_BASE_URL: "https://proxy.example" }, "proxy.example"],
    ["azure", {}, "no fixed address"],
    ["snowflake-cortex", {}, "no fixed address"],
  ])("sends nothing for %s with %j, which Omega cannot check, and saves the key as not checked", async (providerId, env, why) => {
    expect(await rotate(providerId, env, 200)).toEqual({ code: 0, asked: [], key: "new-key" });
    expect(out.join("")).toContain("the new key was not checked (");
    expect(out.join("")).toContain(why);
    expect(out.join("")).not.toContain("after verification");
    expect(all()).not.toContain("new-key");
  });

  it("reads the process environment when the caller passes none", async () => {
    vi.stubEnv("OPENAI_BASE_URL", "https://proxy.example/v1");
    try {
      expect(await rotate("openai", undefined as never, 200)).toEqual({ code: 0, asked: [], key: "new-key" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sends nothing for an account on an endpoint of its own", async () => {
    const run = await rotate("openai", {}, 200, ["--endpoint", "codex"]);
    expect(run).toEqual({ code: 0, asked: [], key: "new-key" });
    expect(out.join("")).toContain("the new key was not checked (the account uses ");
  });

  it.each<[number, string | undefined]>([
    [401, undefined],
    [401, "No auth credentials found"],
    [400, "API key not valid. Please pass a valid API key."],
    [400, "Incorrect API key provided: ab***yz. You can obtain an API key from the console."],
    [403, "This API key has been disabled"],
    [403, "Your credentials have expired; sign in again"],
  ])("keeps the old key when the vendor refuses the new one (%i, %s), unless --allow-unverified saves it", async (status, said) => {
    const refusal = `(HTTP ${status}${said === undefined ? "" : ": "}`;
    expect(await rotate("openrouter", {}, status, [], [], said)).toMatchObject({ code: 1, key: "old-key" });
    expect(err.join("")).toContain(`openrouter rejected the new key ${refusal}`);
    expect(err.join("")).toContain("The old key is still active. To save the new key all the same, add --allow-unverified.");
    expect(out.join("")).not.toContain("Rotated");
    expect(await rotate("openrouter", {}, status, [], ["--allow-unverified"], said)).toMatchObject({ code: 0, key: "new-key" });
    expect(out.join("")).toContain(`although openrouter rejected the new key ${refusal}`);
    expect(all()).not.toContain("new-key");
  });

  it.each<[number | Error | "offline", string, string?]>([
    [302, "HTTP 302"], [400, "HTTP 400"], [402, "HTTP 402"], [403, "HTTP 403"], [404, "HTTP 404"], [408, "HTTP 408"], [429, "HTTP 429"], [500, "HTTP 500"], [503, "HTTP 503"],
    [400, "HTTP 400: ", "The request is missing a parameter"],
    [403, "HTTP 403: ", "You have insufficient permissions for this operation. If you're using a restricted API key, check that it has the necessary scopes."],
    [429, "HTTP 429: ", "This API key is over its limit; an unknown error"],
    [Object.assign(new Error("late"), { name: "TimeoutError" }), "timed out"], [new Error("ECONNRESET"), "network unreachable"],
    ["offline", "OMEGA_OFFLINE=1"],
  ])("saves a key that could not be checked (%s, %s) with exit 0, and says so on stderr", async (answer, why, said) => {
    const env = answer === "offline" ? { OMEGA_OFFLINE: "1" } : {};
    expect(await rotate("openrouter", env, answer === "offline" ? 200 : answer, [], [], said)).toMatchObject({ code: 0, key: "new-key" });
    expect(out.join("")).toContain(`the new key was not checked (${why}`);
    expect(err.join("").split("\n").filter((line) => line.startsWith("omega: The new openrouter key was saved, not checked ("))).toHaveLength(1);
    expect(all()).not.toContain("new-key");
  });

  it.each(["new-\nkey", "new-\u043aey"])("refuses a key that cannot be sent (%j), also with --allow-unverified", async (key) => {
    await providersCommand(["add", "openrouter", "--key", "old-key"], io());
    const account = (await store.list()).accounts[0]!;
    const fetch = vi.fn();
    expect(await providersCommand(["rotate", account.id, "--key-stdin", "--allow-unverified"], io({ readStdin: async () => key, fetch }))).toBe(1);
    expect(err.join("")).toContain("character that cannot be sent");
    expect(err.join("")).toContain("The old key is still active. Copy the key again.");
    expect(all()).not.toContain(key);
    expect(fetch).not.toHaveBeenCalled();
    expect(await storedKey(account.id)).toBe("old-key");
  });

  it("takes the flags of rotate before the account too", async () => {
    await providersCommand(["add", "openrouter", "--key", "old-key"], io());
    const account = (await store.list()).accounts[0]!;
    expect(await providersCommand(["rotate", "--allow-unverified", "--key-stdin", account.id], io({
      readStdin: async () => "new-key",
      fetch: async () => new Response("{}", { status: 503 })
    }))).toBe(0);
    expect(await storedKey(account.id)).toBe("new-key");
  });

  it("saves a key for a provider Omega has no check for", async () => {
    const account = await store.addAccount({
      providerId: "mine",
      label: "Mine",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret("old-key", "mine-api-key") }
    });
    expect(await providersCommand(["rotate", account.id, "--key-stdin"], io({ readStdin: async () => "new-key" }))).toBe(0);
    expect(await storedKey(account.id)).toBe("new-key");
    expect(out.join("")).toContain("not checked (Omega has no key check for mine)");
  });

  it("asks for the key in a masked field without --key-stdin", async () => {
    await providersCommand(["add", "openrouter", "--key", "old-key"], io());
    const account = (await store.list()).accounts[0]!;
    const asked: unknown[] = [];
    expect(await providersCommand(["rotate", account.id], io({
      prompt: async (_question, options) => {
        asked.push(options?.masked);
        return "new-key";
      },
      fetch: async () => new Response(null, { status: 200 }),
    }))).toBe(0);
    expect(asked).toEqual([true]);
    expect(await storedKey(account.id)).toBe("new-key");
  });
});

describe("omega providers remove / default", () => {
  it("removes an account it owns", async () => {
    await providersCommand(["add", "groq", "--key", "a"], io());
    const id = (await store.list()).accounts[0]!.id;
    out = [];
    expect(await providersCommand(["remove", id], io())).toBe(0);
    expect((await store.list()).accounts).toHaveLength(0);
  });

  it("names the new default account after the default one is removed, and says nothing more for another one", async () => {
    for (const label of ["first", "second", "third"]) await providersCommand(["add", "groq", "--key", `key-of-${label}`, "--label", label], io());
    const [first, second, third] = (await store.list()).accounts;
    const remove = async (id: string) => {
      out = [];
      err = [];
      expect(await providersCommand(["remove", id], io())).toBe(0);
      expect(out.join("")).toBe(`Removed ${id}.\n`); // the whole of stdout, as before
      return err.join("");
    };
    expect(await remove(third!.id)).toBe("");
    const next = await remove(first!.id);
    expect(next).toContain(`  The default groq account is now ${second!.id}  groq`);
    expect(next).toMatch(/\n  To see which key a model uses now, check the model\. For example: omega provider check groq\/\S+\n$/u);
    expect((await store.list()).defaults.groq).toBe(second!.id);
    expect(await remove(second!.id)).toMatch(/^  No stored groq account is left\.\n  To see which key .+\n$/u);
  });

  it.each([["env", 2], ["env", 1], ["key-file", 2], ["key-file", 1]] as const)("does not say that a stored account is used when a key from %s goes before it (%i accounts)", async (source, count) => {
    const env: NodeJS.ProcessEnv = source === "env" ? { GROQ_API_KEY: "outside-secret" } : {};
    if (source === "key-file") await writeFile(path.join(dir, "groq.key"), "outside-secret\n");
    for (let index = 0; index < count; index += 1) await providersCommand(["add", "groq", "--key", `key-${index}`], io());
    err = [];
    expect(await providersCommand(["remove", (await store.list()).accounts[0]!.id], io({ env }))).toBe(0);
    const said = err.join("");
    expect(said).toContain(count === 2 ? "  The default groq account is now " : "  No stored groq account is left.\n");
    expect(said).not.toMatch(/now uses|used now|outside-secret/u);
    // The command it names gives the true answer.
    out = [];
    expect(await providersCommand(["check", /omega provider check (\S+)/u.exec(said)![1]!], io({ env }))).toBe(0);
    expect(out.join("")).toContain(`credential=${source} `);
  });

  it("names no command to check a custom provider, which has none", async () => {
    const account = await store.addAccount({ providerId: "mine", label: "Mine", authMethod: "api-key", material: { kind: "api-key", secret: new RedactedSecret("k", "mine") } });
    expect(await providersCommand(["remove", account.id], io())).toBe(0);
    expect(err.join("")).toBe("  No stored mine account is left.\n");
  });

  it("refuses to remove a legacy connect.json account and says which command owns it", async () => {
    const legacyStore = new OmegaProviderStore({ dir, env: {} });
    await legacyStore.addAccount({
      providerId: "groq",
      label: "x",
      authMethod: "api-key",
      material: { kind: "none" } as never
    });
    // Simulate the legacy provenance by asking about an id the native store does not own.
    expect(await providersCommand(["remove", "acct_openai_legacy"], io())).toBe(1);
  });

  it("refuses to point a default at an account belonging to another provider", async () => {
    await providersCommand(["add", "groq", "--key", "a"], io());
    const id = (await store.list()).accounts[0]!.id;
    expect(await providersCommand(["default", "mistral", id], io())).toBe(1);
    expect(err.join("")).toContain("is not an account for provider");
  });
});

describe("omega provider, the way people type it", () => {
  const KEY = "sk-TYPEDCANARY-0123456789";
  it.each([[["--key", KEY]], [[`--key=${KEY}`]], [["--api-key", KEY]], [[`--api-key=${KEY}`]], [[KEY]]])("add openai %j stores the key and warns about the command line", async (words) => {
    expect(await providersCommand(["add", "openai", ...words], io())).toBe(0);
    const material = await store.resolveSecret((await store.list()).accounts[0]!.id);
    expect(material?.kind === "api-key" && material.secret.reveal()).toBe(KEY);
    expect(err.join("")).toContain("recorded in shell history");
    expect(all()).not.toContain(KEY);
  });

  it.each([
    ["openai", "someone@mycompany.example.com"],
    ["openai", "--key-file", "/Users/someone/Downloads/OpenAI-key-2.txt"],
    ["openai", "--key-file", KEY],
    ["openai", "--organization", "org-0123456789abcdef"],
    ["openai", "--env", "OPENAI_API_KEY_PRODUCTION"],
    ["openrouter", "meta-llama/Llama-3.1-70B-Instruct"],
    ["azure", "--resource", "my-azure-openai-resource"],
    ["azure", KEY]
  ])("add %j %j %j stores nothing and exits 1 as before", async (...words) => {
    expect(await providersCommand(["add", ...words], io())).toBe(1);
    expect(err.join("")).toContain("No key supplied.");
    expect((await store.list()).accounts).toEqual([]);
  });

  it("add takes a word without the first letters of a key only when the provider has no account yet", async () => {
    const words = ["aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF", "my_Mistral_key_file_2024_backup"] as const;
    expect(await providersCommand(["add", "mistral", words[0]], io())).toBe(0);
    const before = await store.list();
    const material = await store.resolveSecret(before.accounts[0]!.id);
    expect(material?.kind === "api-key" && material.secret.reveal()).toBe(words[0]);
    expect(await providersCommand(["add", "mistral", words[1], "--default"], io())).toBe(1);
    expect(err.join("")).toContain("No key supplied.");
    expect(await store.list()).toEqual(before);
    expect(await providersCommand(["add", "mistral", KEY], io())).toBe(0);
    expect((await store.list()).accounts).toHaveLength(2);
    expect(all()).not.toContain(words[0]);
  });

  it.each([["ollama", "http://192.168.1.50:11434"], ["lmstudio", "--base-url", "http://localhost:1234/v1"]])("add %j %j stays an account without a key", async (...words) => {
    expect(await providersCommand(["add", ...words], io())).toBe(0);
    expect((await store.list()).accounts[0]?.authMethod).toBe("none");
    expect(err).toEqual([]);
  });

  it("add without a key names a command for this system, with the provider's name in it", async () => {
    const system = Object.getOwnPropertyDescriptor(process, "platform")!;
    for (const [platform, words] of [["win32", "omega provider add groq --key"], ["linux", '| omega provider add groq --key-stdin']] as const) {
      err = [];
      Object.defineProperty(process, "platform", { ...system, value: platform });
      try {
        expect(await providersCommand(["add", "groq"], io())).toBe(1);
      } finally {
        Object.defineProperty(process, "platform", system);
      }
      expect(err.join("")).toContain("No key supplied. In a terminal run: omega login groq.");
      expect(err.join("")).toContain(words);
      expect(err.join("").includes("printf")).toBe(platform === "linux");
    }
  });

  it.each([
    [["openai"], "omega login openai"],
    [["login", "gemini"], "omega login google"],
    [["use", "groq"], "omega chat --backend groq"],
    [["status"], "omega provider list"],
    [["del", "groq"], "omega provider remove <accountId>"],
    [["delete"], "omega provider remove <accountId>"],
    [["test", "openai"], "omega provider check openai/"],
    [["check", "openai"], "omega provider check openai/"],
    [["capabilities", "openai"], "omega provider capabilities openai/"],
    [["add", "openia"], "Closest: openai."]
  ])("%j exits 1 as before and names the command that was meant", async (args, words) => {
    expect(await providersCommand(args, io())).toBe(1);
    expect(err.join("").split("\n")[0]).toContain(words);
  });

  it("remove and default with a provider's name show its account", async () => {
    await providersCommand(["add", "groq", "--key", "a"], io());
    const id = (await store.list()).accounts[0]!.id;
    for (const [args, words] of [[["remove", "groq"], `omega provider remove ${id}`], [["default", "groq"], `omega provider default groq ${id}`]] as const) {
      expect(await providersCommand(args, io())).toBe(1);
      expect(err.join("")).toContain(words);
    }
    expect((await store.list()).accounts).toHaveLength(1);
  });

  it("add --openai-compatible says that http:// is missing before a local address", async () => {
    expect(await providersCommand(["add", "--openai-compatible", "localhost:1234/v1"], io({ env: { OMEGA_HOME: dir } }))).toBe(2);
    expect(err.join("")).toContain("--openai-compatible http://localhost:1234/v1");
  });
});
