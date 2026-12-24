import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthCommandIo } from "./auth-command.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";
import { loadGatewayAuth, saveGatewayAuth } from "./gateway-auth-store.js";
import { runCliLogoutCommand } from "./gateway-cli-commands.js";
import { setupCommand } from "./setup-command.js";

function capture(): { stream: { write(v: string): boolean }; text: () => string } {
  const parts: string[] = [];
  return { stream: { write: (v: string) => (parts.push(v), true) }, text: () => parts.join("") };
}

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-words-"));
  env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("a word after omega setup", () => {
  async function setup(args: readonly string[], extra: Partial<AuthCommandIo> = {}) {
    const out = capture();
    const err = capture();
    const code = await setupCommand(args, {
      stdout: out.stream,
      stderr: err.stream,
      env,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: home,
      isTty: false,
      ...extra,
    });
    return { code, out: out.text(), err: err.text() };
  }

  it.each([
    [["list"]],
    [["no-such-file.json"]],
    [["--spec", "no-such-file.json"]],
    [["openai"]],
    [["claude-code"]],
  ])("goes on without %j when there is no terminal, as setup without a word", async (args) => {
    const plain = await setup([]);
    const run = await setup(args);
    expect(plain.err).toBe("");
    expect(run.code, run.err).toBe(0);
    expect(run.out).toBe(plain.out);
    expect(run.err).toMatch(/^omega setup: .* was not used\. .*--answers <json-or-file>.*\n$/u);
    // A key typed on the command line stays in the shell's history, so the line names the pipe.
    expect(run.err).toMatch(/pipe it in to: omega login <vendor> --api-key --key-stdin\n$/u);
  });

  it("keeps stdout one JSON object with --json", async () => {
    for (const args of [
      ["openai", "--json"],
      ["--spec", "bad.json", "--json"],
    ]) {
      const run = await setup(args);
      expect(run.code, run.err).toBe(0);
      expect(JSON.parse(run.out)).toHaveProperty("setupOnboarding");
      expect(run.err).toContain("was not used");
    }
  });

  it("does not repeat a word that can be a secret, and names the vendor that was meant", async () => {
    const secret = ["sk", "proj", "0123456789abcdefghij"].join("-");
    expect((await setup([secret])).err).not.toContain(secret);
    expect((await setup([secret])).err).toContain("(not shown)");
    expect((await setup(["opneai"])).err).toContain("Did you mean openai?");
  });

  it("asks for the vendor's key at a terminal, and only says so for a word that is no vendor", async () => {
    const questions: string[] = [];
    const prompt = async (question: string) => (questions.push(question), "");
    const vendor = await setup(["openai"], { isTty: true, prompt });
    expect(vendor.err).not.toContain("was not used");
    expect(questions[0]).toContain("openai API key");
    questions.length = 0;
    const other = await setup(["list"], {
      isTty: true,
      prompt: async (question) => (questions.push(question), "skip"),
    });
    expect(other.err).toContain("was not used");
    expect(questions[0]).not.toContain("API key:");
  });

  it("still refuses a wrong name after --provider", async () => {
    const run = await setup(["--provider", "opneai"]);
    expect(run.code).toBe(2);
    expect(run.err).toContain("Unsupported vendor");
  });
});

describe("a word after omega logout", () => {
  function signIn(): void {
    saveGatewayAuth(
      {
        gatewayUrl: "https://gateway.example.com",
        authMode: "device",
        accessToken: ["gw", "words", "token", "1234"].join("-"),
        savedAt: new Date().toISOString(),
        user: { id: "u1", email: "user@example.com", name: "User" },
        org: { id: "o1", name: "Org", plan: "pro" },
      },
      env,
    );
  }

  async function logout(
    args: readonly string[],
    how: { isTty: boolean; stdoutIsTty: boolean; ci: string } = {
      isTty: false,
      stdoutIsTty: false,
      ci: "",
    },
  ) {
    signIn();
    const out = capture();
    const err = capture();
    const code = await runCliLogoutCommand(args, {
      stdout: Object.assign(out.stream, { isTTY: how.stdoutIsTty }),
      stderr: err.stream,
      env: { ...env, CI: how.ci },
      isTty: how.isTty,
      fetchImpl: (async () => new Response("{}", { status: 200 })) as typeof fetch,
    });
    return { code, out: out.text(), err: err.text(), signedIn: loadGatewayAuth(env) !== undefined };
  }

  it.each([[[]], [["gateway"]], [["future-agi"]], [["futureagi"]], [["Gateway", "--json"]]])(
    "signs out of the gateway with %j",
    async (args) => {
      expect(await logout(args)).toMatchObject({ code: 0, signedIn: false });
    },
  );

  it.each([[["list"]], [["no-such-file.json"]], [["gatewy"]], [["opneai"]]])(
    "refuses %j, keeps the sign-in and names the command that works",
    async (args) => {
      const run = await logout(args);
      expect(run).toMatchObject({ code: 2, signedIn: true });
      expect(run.err).toContain("run: omega logout\n");
    },
  );

  it("passes over an option it does not have and the word after it", async () => {
    const run = await logout(["--spec", "no-such-file.json"]);
    expect(run).toMatchObject({ code: 0, signedIn: false });
    expect(run.err).toContain("ignoring unrecognized logout option --spec and the word after it");
    expect(run.err).not.toContain("no-such-file.json");
    const json = await logout(["--spec", "bad.json", "--json"]);
    expect(json).toMatchObject({ code: 0, signedIn: false });
    expect(JSON.parse(json.out)).toMatchObject({ ok: true, loggedOut: true });
  });

  it("never passes over a word that names a sign-in or is close to one", async () => {
    expect(await logout(["--quiet", "opneai"])).toMatchObject({ code: 2, signedIn: true });
    expect(await logout(["--quiet", "openai"])).toMatchObject({ code: 2, signedIn: true });
  });

  // 1.9.0 signs out of the gateway for each of these and keeps every key.
  describe.each([
    ["a script", { isTty: false, stdoutIsTty: false, ci: "" }],
    ["a script that keeps its output", { isTty: true, stdoutIsTty: false, ci: "" }],
    ["a script with typed input closed", { isTty: false, stdoutIsTty: true, ci: "" }],
    ["a CI job with a terminal", { isTty: true, stdoutIsTty: true, ci: "true" }],
    ["a person", { isTty: true, stdoutIsTty: true, ci: "" }],
  ] as const)("that names a saved key, for %s", (who, how) => {
    it.each([
      [["openai"], "omega auth logout openai"],
      [["gpt"], "omega auth logout openai"],
      [["--openai"], "omega auth logout openai"],
      [["--vendor", "openai"], "omega auth logout openai"],
      [["--", "openai"], "omega auth logout openai"],
      [["--all"], "omega auth logout --all"],
      [["--all", "gateway"], "omega auth logout --all"],
      [["openai", "--json"], "omega auth logout openai"],
      [["--all", "--json"], "omega auth logout --all"],
      [["--claude-token", "--yes"], "omega auth logout --claude-token"],
      [["custom"], "omega auth logout custom"],
    ])("%j", async (args, other) => {
      const store = new OmegaConnectStore({ dir: home, env });
      await store.setCredential({
        vendor: "openai",
        authMode: "apiKey",
        secret: new RedactedSecret(["sk", "words", "0123456789abcdef"].join("-")),
        source: "manual",
      });
      const run = await logout(args, how);
      const kept = (await store.load()).credentials.openai !== undefined;
      if (who === "a person" && !args.includes("--json")) {
        expect(run.code, run.err).toBe(0);
        expect(kept).toBe(!/openai|gpt|--all/u.test(args.join(" ")));
        expect(run.signedIn).toBe(!args.includes("--all"));
        if (args.includes("--all")) expect(run.out).toContain("openai, gateway");
        return;
      }
      expect(run).toMatchObject({ code: 2, signedIn: true });
      expect(kept).toBe(true);
      const said = args.includes("--json")
        ? (JSON.parse(run.out) as { ok: boolean; loggedOut: boolean; error: string })
        : { ok: false, loggedOut: false, error: run.err };
      expect(said).toMatchObject({ ok: false, loggedOut: false });
      expect(said.error).toContain("Nothing was removed or signed out.");
      expect(said.error).toContain("run: omega logout gateway");
      expect(said.error).toContain(`run: ${other}`);
    });
  });
});
