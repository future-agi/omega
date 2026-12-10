// F-L04-03, decision D1 (lead ruling 72, interim (b)): Omega never signs in to a Claude plan as
// Claude Code. `omega login claude` signs in to the Anthropic Console for a metered API key, and the
// "Claude subscription" choice is a route that runs the user's own Claude Code binary. Every seam is
// injected: no browser opens, no request is sent, no real Claude Code store is read.
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authCommand, loginCommand, loginViaOAuth, type AuthCommandIo } from "./auth-command.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";

const CONSOLE_KEYS_PAGE = /https:\/\/platform\.claude\.com\/settings\/keys/;
const PASTED_KEY = "sk-ant-api03-CONSOLEKEYvalue4242";
const CLAUDE_FOUND = { ok: true as const, path: "/opt/tools/bin/claude" };
// The lookup's own wording (findClaudeCodeBinary in @omega/code-worker-adapter), which the route prints as is.
const CLAUDE_ABSENT = {
  ok: false as const,
  reason: "Claude Code (`claude`) was not found (no executable `claude` on PATH). Omega uses a Claude subscription only by " +
    "running Claude Code itself: install Claude Code, run `claude` once to sign in with your Claude account, then retry " +
    "(or pass --claude-bin <path>). To use Claude with a metered Anthropic API key instead, run `omega login claude`."
};

interface Recorder {
  readonly io: AuthCommandIo;
  readonly text: () => string;
  readonly opened: string[];
  readonly fetched: string[];
  readonly prompts: string[];
  readonly claudeStoreReads: () => number;
}

describe("Claude login routes", () => {
  let home: string;
  let store: OmegaConnectStore;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-claude-d1-"));
    store = new OmegaConnectStore({ dir: home });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function recorder(options: {
    readonly answers?: readonly string[];
    readonly tty?: boolean;
    readonly claude?: typeof CLAUDE_FOUND | typeof CLAUDE_ABSENT;
  } = {}): Recorder {
    const out: string[] = [];
    const opened: string[] = [];
    const fetched: string[] = [];
    const prompts: string[] = [];
    const answers = [...(options.answers ?? [])];
    let claudeStoreReads = 0;
    const io = {
      stdout: { write: (value: string) => (out.push(value), true) },
      env: {} as NodeJS.ProcessEnv,
      store,
      isTty: options.tty ?? false,
      ...(options.answers !== undefined
        ? { prompt: async (question: string) => (prompts.push(question), answers.shift() ?? "") }
        : {}),
      openBrowser: (url: string) => { opened.push(url); },
      fetch: (async (url: string | URL | Request) => {
        fetched.push(String(url));
        throw new Error("no request may be sent");
      }) as unknown as typeof fetch,
      now: () => 1000,
      autoCallback: (url: string) => ({ code: "code-1", state: new URL(url).searchParams.get("state") ?? "" }),
      // The Claude Code binary lookup seam; and the old Claude Code credential reader, which must never run.
      locateClaudeCode: () => options.claude ?? CLAUDE_FOUND,
      readClaude: async () => {
        claudeStoreReads += 1;
        return {
          ok: true,
          credential: { vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret("sk-ant-oat01-FROMCLAUDE", "x"), source: "reuse" },
          origin: "fixture"
        };
      }
    } as unknown as AuthCommandIo;
    return { io, text: () => out.join(""), opened, fetched, prompts, claudeStoreReads: () => claudeStoreReads };
  }

  it("omega login claude opens the Anthropic Console API-keys page and stores the pasted key as an API key; no OAuth request runs", async () => {
    const r = recorder({ answers: [PASTED_KEY], tty: true });
    const code = await loginCommand(["claude"], r.io);
    expect(code).toBe(0);
    expect(r.opened).toHaveLength(1);
    expect(r.opened[0]).toMatch(CONSOLE_KEYS_PAGE);
    expect(r.fetched).toEqual([]);
    expect(r.text()).not.toContain(PASTED_KEY);
    const stored = (await store.load()).credentials.anthropic;
    expect(stored?.authMode).toBe("apiKey");
    expect(stored?.secret.reveal()).toBe(PASTED_KEY);
  });

  it("omega login claude with no terminal and no --key refuses, names the Console page and stores nothing", async () => {
    const r = recorder({ tty: false });
    const code = await loginCommand(["claude"], r.io);
    expect(code).toBe(1);
    expect(r.text()).toMatch(CONSOLE_KEYS_PAGE);
    expect(r.text()).toContain("--key");
    expect(r.opened).toEqual([]);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });

  it("omega login --reuse reads no Claude credential: with Claude Code installed it names the code-worker route and stores nothing", async () => {
    const r = recorder({ claude: CLAUDE_FOUND });
    const code = await loginCommand(["--reuse"], r.io);
    expect(code).toBe(0);
    expect(r.text()).toContain("/opt/tools/bin/claude");
    expect(r.text()).toContain("omega code-worker chat --provider claude-code");
    expect(r.claudeStoreReads()).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });

  it("omega login --reuse prints exactly this hint beside the Claude Code route", async () => {
    const r = recorder({ claude: CLAUDE_FOUND });
    expect(await loginCommand(["--reuse"], r.io)).toBe(0);
    expect(r.text()).toBe(
      "Claude Code found: /opt/tools/bin/claude\n" +
        "Omega uses your Claude subscription by running Claude Code itself, signed in with your own Claude account.\n" +
        "This route reads and stores no Claude credential, and nothing was changed. Run a coding task through it:\n" +
        '  omega code-worker chat --provider claude-code --task "..." [--sandbox-root <dir>] [--permission-mode acceptEdits --allow-accept-edits]\n' +
        "Without the last two flags Claude Code runs in its default mode, where nobody can approve a file edit that needs\n" +
        "approval: Claude Code refuses it, and the run exits 1 and names those two flags for an edit inside the sandbox root.\n" +
        "If it is not signed in yet, run `claude` once. For `omega chat` and the Anthropic API, use an API key: `omega login claude`.\n"
    );
  });

  it("omega login --reuse without Claude Code installed fails with a clear error naming `claude` and the API-key route", async () => {
    const r = recorder({ claude: CLAUDE_ABSENT });
    const code = await loginCommand(["--reuse"], r.io);
    expect(code).toBe(1);
    expect(r.text()).toMatch(/Claude Code \(`claude`\) was not found/);
    expect(r.text()).toContain("omega login claude");
  });

  it("the picker's Claude subscription choice is the Claude Code route and asks no terms question", async () => {
    const r = recorder({ answers: ["1"], claude: CLAUDE_FOUND });
    const code = await loginCommand([], r.io);
    expect(code).toBe(0);
    expect(r.prompts).toEqual(["Choose [1/2/3]: "]);
    expect(r.text()).toContain("omega code-worker chat --provider claude-code");
    expect(r.claudeStoreReads()).toBe(0);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });

  it("the picker's Anthropic API key choice opens the Console API-keys page before asking for the key", async () => {
    const r = recorder({ answers: ["2", PASTED_KEY], tty: true });
    const code = await loginCommand([], r.io);
    expect(code).toBe(0);
    expect(r.opened).toHaveLength(1);
    expect(r.opened[0]).toMatch(CONSOLE_KEYS_PAGE);
    expect((await store.load()).credentials.anthropic?.authMode).toBe("apiKey");
  });

  it("loginViaOAuth for anthropic (the TUI entry point) opens no browser, sends nothing and stores nothing", async () => {
    await store.acknowledgeTos("2026-10-22T00:00:00Z");
    const r = recorder({ answers: [], tty: true });
    const code = await loginViaOAuth(store, "anthropic", r.io);
    expect(code).toBe(1);
    expect(r.opened).toEqual([]);
    expect(r.fetched).toEqual([]);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });

  it("the subscription terms notice no longer says Omega identifies itself as Claude Code", async () => {
    const r = recorder({ tty: false });
    await authCommand(["login", "--openai", "--oauth"], r.io);
    expect(r.text()).toMatch(/acknowledg/i);
    expect(r.text()).not.toMatch(/Claude Code/);
  });

  it("auth status reports a Claude token stored by an earlier version as not used, with no Claude Code identity line", async () => {
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-LEGACYtoken5151", "anthropic-oauth"),
      source: "login"
    });
    const r = recorder();
    expect(await authCommand(["status"], r.io)).toBe(0);
    expect(r.text()).toMatch(/anthropic: oauth .*not used/);
    expect(r.text()).not.toContain("LEGACYtoken5151");
    expect(r.text()).not.toMatch(/as the Claude Code CLI/);
  });

  it("auth status names a stored Claude token and the command that removes only it, in one line", async () => {
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret("sk-ant-oat01-LEGACYtoken5151", "anthropic-oauth"),
      source: "login"
    });
    const r = recorder();
    expect(await authCommand(["status"], r.io)).toBe(0);
    const line = r.text().split("\n").find((text) => text.startsWith("  anthropic: "));
    expect(line).toMatch(/^  anthropic: oauth \(login\) \S+ · not used, kept in quarantine: /u);
    expect(line?.replace(/^  anthropic: oauth \(login\) \S+/u, "")).toBe(
      " · not used, kept in quarantine: Omega never sends a Claude subscription token. `omega auth logout --claude-token` " +
        "removes only this token and `omega login claude` replaces it with an API key, each after asking (or with --yes); " +
        "`omega login --reuse` shows the Claude Code route"
    );
    expect(r.text()).not.toContain("LEGACYtoken5151");
  });

  it("auth status names the Claude Code route and where `claude` was found", async () => {
    const r = recorder({ claude: CLAUDE_FOUND });
    expect(await authCommand(["status"], r.io)).toBe(0);
    expect(r.text()).toMatch(/claude-code: .*\/opt\/tools\/bin\/claude/);
  });
});

/**
 * Lead ruling 115 (5): a Claude subscription token an earlier version stored is kept in quarantine, never
 * deleted by Omega on its own. `omega auth logout --claude-token` removes only that token, and only after a
 * typed y in a terminal or an explicit --yes.
 */
describe("omega auth logout --claude-token removes only the quarantined Claude token, after asking", () => {
  const TOKEN = ["sk", "ant", "oat01", "QUARANTINEDtoken7171"].join("-");
  let home: string;
  let store: OmegaConnectStore;
  let file: string;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-claude-token-remove-"));
    store = new OmegaConnectStore({ dir: home });
    file = store.file;
    await store.acknowledgeTos("2026-10-22T00:00:00Z");
    await store.setCredential({ vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("sk-openai-KEPTkey", "openai-apiKey"), source: "manual" });
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret(TOKEN, "anthropic-oauth"),
      refreshToken: new RedactedSecret("sk-ant-ort01-REFRESH", "anthropic-refresh"),
      source: "login"
    });
    // An entry this version does not know (a later version's vendor) must survive the removal as written.
    const raw = JSON.parse(readFileSync(file, "utf8")) as { credentials: Record<string, unknown> };
    raw.credentials.futurevendor = { authMode: "apiKey", secret: "future-KEPT", source: "manual" };
    writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
    chmodSync(file, 0o600);
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function io(options: { readonly answers?: readonly string[]; readonly tty?: boolean } = {}) {
    const out: string[] = [];
    const prompts: string[] = [];
    const answers = [...(options.answers ?? [])];
    return {
      prompts,
      text: () => out.join(""),
      io: {
        stdout: { write: (value: string) => (out.push(value), true) },
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: options.tty ?? false,
        ...(options.answers !== undefined ? { prompt: async (question: string) => (prompts.push(question), answers.shift() ?? "") } : {})
      } as unknown as AuthCommandIo
    };
  }

  function withoutAnthropic(raw: string): unknown {
    const parsed = JSON.parse(raw) as { credentials: Record<string, unknown> };
    delete parsed.credentials.anthropic;
    return parsed;
  }

  it("after a typed y it removes that token and nothing else: every other entry is kept as written", async () => {
    const before = readFileSync(file, "utf8");
    const r = io({ answers: ["y"], tty: true });
    expect(await authCommand(["logout", "--claude-token"], r.io)).toBe(0);
    expect(r.prompts).toHaveLength(1);
    expect(r.prompts[0]).toMatch(new RegExp(
      `^Remove the Claude subscription token stored for anthropic in ${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(\\S+\\)\\? ` +
        "Only that token is removed\\. Type y to remove it: $"
    ));
    expect(r.prompts[0]).not.toContain(TOKEN);
    expect(r.text()).toBe(`Removed the Claude subscription token stored for anthropic from ${file}; nothing else in it was changed.\n`);
    const after = readFileSync(file, "utf8");
    expect(JSON.parse(after)).toEqual(withoutAnthropic(before));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect((await store.load()).credentials.openai?.secret.reveal()).toBe("sk-openai-KEPTkey");
  });

  it("with --yes it removes the token without a question, and without a terminal", async () => {
    const before = readFileSync(file, "utf8");
    const r = io({ tty: false });
    expect(await authCommand(["logout", "--claude-token", "--yes"], r.io)).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(withoutAnthropic(before));
  });

  it("refuses without confirmation: no terminal and no --yes removes nothing", async () => {
    const before = readFileSync(file, "utf8");
    const r = io({ tty: false });
    expect(await authCommand(["logout", "--claude-token"], r.io)).toBe(1);
    expect(r.text()).toBe(
      `Removing the Claude subscription token stored for anthropic in ${file} needs confirmation: run ` +
        "`omega auth logout --claude-token` in a terminal and type y, or add --yes. Nothing removed.\n"
    );
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("any answer other than y removes nothing", async () => {
    const before = readFileSync(file, "utf8");
    for (const answer of ["n", "", "yes please"]) {
      const r = io({ answers: [answer], tty: true });
      expect(await authCommand(["logout", "--claude-token"], r.io)).toBe(1);
      expect(r.text()).toBe("Not removed.\n");
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("never removes an anthropic API key, and takes no argument but --yes", async () => {
    await store.setCredential({ vendor: "anthropic", authMode: "apiKey", secret: new RedactedSecret("sk-ant-api03-KEPT", "anthropic-apiKey"), source: "manual" });
    const before = readFileSync(file, "utf8");
    const r = io({ answers: ["y"], tty: true });
    expect(await authCommand(["logout", "--claude-token", "--yes"], r.io)).toBe(0);
    expect(r.text()).toBe(`No Claude subscription token is stored in ${file}; nothing removed (the anthropic API key there is kept).\n`);
    expect(r.prompts).toEqual([]);
    const extra = io({ tty: false });
    expect(await authCommand(["logout", "--claude-token", "--openai"], extra.io)).toBe(1);
    expect(extra.text()).toBe("omega auth logout --claude-token takes no argument but --yes: drop --openai.\n");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("--claude-token=<anything> is a usage error naming the flag: it never falls through to the anthropic default", async () => {
    const before = readFileSync(file, "utf8");
    for (const args of [["logout", "--claude-token=yes"], ["logout", `--claude-token=${TOKEN}`], ["logout", "--anthropic", "--claude-token=", "--yes"]]) {
      const r = io({ answers: ["y"], tty: true });
      expect(await authCommand(args, r.io)).toBe(1);
      expect(r.text()).toBe(
        "--claude-token takes no value: write omega auth logout --claude-token [--yes], not --claude-token=<value>. Nothing removed.\n"
      );
      expect(r.prompts).toEqual([]);
    }
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("an argument after --claude-token that is not a flag is refused without repeating it (it may be the token)", async () => {
    const before = readFileSync(file, "utf8");
    const r = io({ tty: false });
    expect(await authCommand(["logout", "--claude-token", TOKEN], r.io)).toBe(1);
    expect(r.text()).toBe("omega auth logout --claude-token takes no argument but --yes: drop the argument that is not a flag (not shown).\n");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("omega auth logout and --anthropic ask first when the anthropic entry is the quarantined token", async () => {
    const before = readFileSync(file, "utf8");
    for (const args of [["logout"], ["logout", "--anthropic"], ["logout", "claude"]]) {
      const refused = io({ tty: false });
      expect(await authCommand(args, refused.io)).toBe(1);
      expect(refused.text()).toBe(
        `Removing the Claude subscription token stored for anthropic in ${file} needs confirmation: run ` +
          "`omega auth logout --claude-token` in a terminal and type y, or add --yes. Nothing removed.\n"
      );
      const declined = io({ answers: ["n"], tty: true });
      expect(await authCommand(args, declined.io)).toBe(1);
      expect(declined.prompts).toHaveLength(1);
      expect(declined.prompts[0]).toMatch(/^Remove the Claude subscription token stored for anthropic in .+ Only that token is removed\. Type y to remove it: $/u);
      expect(declined.prompts[0]).not.toContain(TOKEN);
      expect(declined.text()).toBe("Not removed.\n");
      expect(readFileSync(file, "utf8")).toBe(before);
    }
    const r = io({ answers: ["y"], tty: true });
    expect(await authCommand(["logout", "--anthropic"], r.io)).toBe(0);
    expect(r.text()).toBe(`Removed the Claude subscription token stored for anthropic from ${file}; nothing else in it was changed.\n`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(withoutAnthropic(before));
  });

  it("omega auth logout --yes removes the quarantined token without a question; an API key is removed as before", async () => {
    const before = readFileSync(file, "utf8");
    const r = io({ tty: false });
    expect(await authCommand(["logout", "--yes"], r.io)).toBe(0);
    expect(r.text()).toBe(`Removed the Claude subscription token stored for anthropic from ${file}; nothing else in it was changed.\n`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(withoutAnthropic(before));
    await store.setCredential({ vendor: "anthropic", authMode: "apiKey", secret: new RedactedSecret("sk-ant-api03-GONE", "anthropic-apiKey"), source: "manual" });
    const key = io({ tty: false });
    expect(await authCommand(["logout", "--anthropic"], key.io)).toBe(0);
    expect(key.text()).toBe(`Removed anthropic credential from ${file}.\n`);
    expect((await store.load()).credentials.anthropic).toBeUndefined();
  });
});

/**
 * Every command that stores an anthropic API key says so, and asks first, when the key would replace the
 * quarantined Claude subscription token: a typed y in a terminal, or --yes. Without either it stores nothing.
 */
describe("an anthropic API key that would replace the quarantined Claude token says so and asks first", () => {
  const TOKEN = ["sk", "ant", "oat01", "QUARANTINEDtoken8181"].join("-");
  const KEY = "sk-ant-api03-REPLACINGkey9292";
  let home: string;
  let store: OmegaConnectStore;
  let file: string;
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-claude-token-replace-"));
    store = new OmegaConnectStore({ dir: home });
    file = store.file;
    await store.setCredential({ vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("sk-openai-KEPTkey", "openai-apiKey"), source: "manual" });
    await store.setCredential({ vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret(TOKEN, "anthropic-oauth"), source: "login" });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function io(options: { readonly answers?: readonly string[]; readonly tty?: boolean } = {}) {
    const out: string[] = [];
    const prompts: string[] = [];
    const answers = [...(options.answers ?? [])];
    return {
      prompts,
      text: () => out.join(""),
      io: {
        stdout: { write: (value: string) => (out.push(value), true) },
        env: {} as NodeJS.ProcessEnv,
        store,
        isTty: options.tty ?? false,
        openBrowser: () => undefined,
        ...(options.answers !== undefined ? { prompt: async (question: string) => (prompts.push(question), answers.shift() ?? "") } : {})
      } as unknown as AuthCommandIo
    };
  }

  function notice(): string {
    return `The anthropic entry in ${file} is a Claude subscription token an earlier version stored, kept in ` +
      `quarantine (${new RedactedSecret(TOKEN, "anthropic-oauth").preview()}); this API key replaces it.\n`;
  }

  it("omega login claude --key without a terminal or --yes says so and stores nothing", async () => {
    const before = readFileSync(file, "utf8");
    for (const args of [["claude", "--key", KEY], ["anthropic", "--api-key", "--key", KEY]]) {
      const r = io({ tty: false });
      expect(await loginCommand(args, r.io)).toBe(1);
      expect(r.text()).toBe(
        notice() + "Replacing it needs confirmation: run the command in a terminal and type y, or add --yes. Nothing stored; the token is kept.\n"
      );
      expect(r.text()).not.toContain(TOKEN);
      expect(r.text()).not.toContain(KEY);
    }
    const auth = io({ tty: false });
    expect(await authCommand(["login", "--anthropic", "--api-key", "--key", KEY], auth.io)).toBe(1);
    expect(auth.text()).toContain("Nothing stored; the token is kept.");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("asks first: any answer but y stores nothing, and a typed y replaces the token with the key", async () => {
    const before = readFileSync(file, "utf8");
    for (const answer of ["n", "", "yes please"]) {
      const r = io({ answers: [answer], tty: true });
      expect(await loginCommand(["claude", "--key", KEY], r.io)).toBe(1);
      expect(r.prompts).toEqual(["Replace the token with this API key? Type y to replace it: "]);
      expect(r.text()).toBe(notice() + "Not stored; the token is kept.\n");
    }
    expect(readFileSync(file, "utf8")).toBe(before);
    const r = io({ answers: ["y"], tty: true });
    expect(await loginCommand(["claude", "--key", KEY], r.io)).toBe(0);
    const preview = new RedactedSecret(KEY, "anthropic-apiKey").preview();
    expect(r.text().startsWith(notice() + `Stored anthropic API key (${preview}) in ${file}; it replaced the Claude subscription token.\n`)).toBe(true);
    const stored = await store.load();
    expect(stored.credentials.anthropic?.authMode).toBe("apiKey");
    expect(stored.credentials.anthropic?.secret.reveal()).toBe(KEY);
    expect(stored.credentials.openai?.secret.reveal()).toBe("sk-openai-KEPTkey");
  });

  it("--yes answers for the caller, on omega login claude and on omega login anthropic --api-key", async () => {
    for (const args of [["claude", "--key", KEY, "--yes"], ["anthropic", "--api-key", "--key", KEY, "--yes"]]) {
      await store.setCredential({ vendor: "anthropic", authMode: "oauth", secret: new RedactedSecret(TOKEN, "anthropic-oauth"), source: "login" });
      const r = io({ tty: false });
      expect(await loginCommand(args, r.io)).toBe(0);
      expect(r.prompts).toEqual([]);
      expect(r.text()).toContain(notice() + "Stored anthropic API key (");
      expect(r.text()).toContain("; it replaced the Claude subscription token.\n");
      expect((await store.load()).credentials.anthropic?.secret.reveal()).toBe(KEY);
    }
  });

  it("with no Claude token stored, an API key is stored as before, with no question", async () => {
    await store.clearCredential("anthropic");
    const r = io({ tty: false });
    expect(await loginCommand(["claude", "--key", KEY], r.io)).toBe(0);
    expect(r.text().startsWith(`Stored anthropic API key (${new RedactedSecret(KEY, "anthropic-apiKey").preview()}) in ${file}.\n`)).toBe(true);
    expect(r.prompts).toEqual([]);
  });
});
