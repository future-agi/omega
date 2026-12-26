import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentSpec, Message } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { setModelRegistryProjectRoot } from "../connect/model-registry-overlay.js";
import { confirmProjectProviders, projectProviderEntries, unconfirmedProjectProviders } from "../connect/project-provider-boundary.js";
import { resolveProjectId } from "./agent-runtime.js";
import type { CdRoute } from "./cd-provider.js";
import type { CarriedAutoModel } from "./auto-model-carried.js";
import { cdRelaunchArgs, createCdSlashCommand, resolveCdTarget } from "./cd-surface.js";
import { chatRelaunchArgv, pendingChatRelaunch, runChatRelaunchSync, takeChatRelaunch } from "./chat-relaunch.js";
import { noteConnectedAddress } from "./custom-providers/connected-address.js";
import { recordDirectoryTrustDecision, savedDirectoryTrustDecision } from "./directory-trust.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { findChatSessionRecord, openChatSessionStore, restoreTranscript, restoreTuiTurnQueue } from "./session-controls.js";
import { createTuiTurnQueue, createTuiTurnQueuePersistence } from "./tui/turn-queue.js";
import { resolveChatProfileEnvironment } from "./config.js";
import { createProfile } from "./profiles.js";
import type { ChatCommandIo, ChatProfileSelection } from "./types.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore, type ConnectVendor } from "../connect/store.js";
import { setOwnProviderInUse } from "../connect/own-provider-in-use.js";

const roots: string[] = [];
afterEach(() => {
  takeChatRelaunch();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): { root: string; from: string; to: string; env: NodeJS.ProcessEnv } {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-cd-"));
  roots.push(root);
  const from = path.join(root, "from");
  const to = path.join(root, "to");
  mkdirSync(from, { recursive: true });
  mkdirSync(to, { recursive: true });
  return { root, from, to, env: { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") } };
}

const agent: AgentSpec = { id: "omega-chat", name: "Omega chat", model: "echo", instructions: "" };
const history: Message[] = [
  { role: "user", content: "what is in this folder?" },
  { role: "assistant", content: "two files" }
];

function run(input: { from: string; env: NodeJS.ProcessEnv; confirm?: (request: { command: string }) => Promise<boolean>; launchArgs?: readonly string[]; json?: boolean; route?: CdRoute; handOverWaiting?: Parameters<typeof createCdSlashCommand>[0]["handOverWaiting"]; auto?: CarriedAutoModel | undefined; profile?: ChatProfileSelection; incognito?: boolean }) {
  let out = "";
  const io: ChatCommandIo = { env: input.env, ...(input.profile !== undefined ? { profile: input.profile } : {}), stdout: { write: (text: string) => { out += text; return true; } } } as ChatCommandIo;
  const promptIo: ChatCommandIo = { ...io, ...(input.confirm !== undefined ? { confirm: input.confirm as ChatCommandIo["confirm"] } : {}) } as ChatCommandIo;
  let persisted = 0;
  const command = createCdSlashCommand<unknown>({
    io,
    promptIo,
    json: input.json ?? false,
    isTty: false,
    workspaceRoot: input.from,
    launchArgs: input.launchArgs ?? ["--backend", "echo", "--workspace", input.from, "--session", "chat-1"],
    ...(input.route !== undefined ? { getRoute: () => input.route } : {}),
    autoModel: () => input.auto,
    getSessionId: () => "chat-1",
    getHistory: () => history,
    getAgentSpec: () => agent,
    persistCurrent: async () => { persisted += 1; },
    isIncognito: () => input.incognito === true,
    ...(input.handOverWaiting !== undefined ? { handOverWaiting: input.handOverWaiting } : {}),
    env: input.env
  });
  return { command, output: () => out, persisted: () => persisted };
}

describe("/cd", () => {
  it.each(["free", "pinned", undefined] as const)("tells the chat there of /model auto: %s", async (auto) => {
    const { from, to, env } = fixture();
    await run({ from, env, auto, confirm: async () => true }).command.run(`/cd ${to}`, {} as never);
    const envs: NodeJS.ProcessEnv[] = [];
    runChatRelaunchSync(takeChatRelaunch()!, { env: { ...env }, spawn: ((_command: string, _args: readonly string[], options: { env: NodeJS.ProcessEnv }) => { envs.push(options.env); return { status: 0 }; }) as never });
    expect(envs[0]?.OMEGA_CHAT_AUTO_MODEL).toBe(auto);
  });

  it("asks for trust in the new folder, carries the history there and restarts the chat on it", async () => {
    const { from, to, env } = fixture();
    const asked: string[] = [];
    const cd = run({ from, env, confirm: async (request) => { asked.push(request.command); return true; } });
    await cd.command.run(`/cd ${path.relative(from, to)}`, {} as never);
    expect(asked).toEqual([expect.stringContaining(`trust ${to}`)]);
    expect(savedDirectoryTrustDecision({ workspaceRoot: to, env })).toBe("trusted");
    expect(cd.persisted()).toBe(1);
    expect(cd.output()).toContain(`Moving this chat to ${to}`);
    const request = pendingChatRelaunch();
    expect(request).toBeDefined();
    expect(request!.cwd).toBe(to);
    // --workspace and --session are replaced; every other launch flag is kept.
    expect(request!.args).toEqual(["--backend", "echo", "--workspace", to, "--session", "chat-1"]);
    // The new folder's store holds the conversation under the session the relaunch opens.
    const store = openChatSessionStore(request!.args, to);
    const record = findChatSessionRecord(await store.list(), "chat-1", resolveProjectId(request!.args, to));
    expect(record).toBeDefined();
    expect(restoreTranscript(record!).map((m) => m.content)).toEqual(["what is in this folder?", "two files"]);
    expect(record!.metadata?.movedFrom).toEqual({ workspace: from, sessionId: "chat-1" });
    expect(request!.recordId).toBe(record!.id);
  });

  it("an incognito chat stays where it is, and nothing of it is saved in the other folder", async () => {
    const { from, to, env } = fixture();
    const asked: string[] = [];
    const cd = run({ from, env, incognito: true, confirm: async (request) => { asked.push(request.command); return true; } });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(cd.output()).toContain("Not moved: this chat is incognito");
    expect(pendingChatRelaunch()).toBeUndefined();
    expect(asked).toEqual([]);
    expect(cd.persisted()).toBe(0);
    expect(existsSync(path.join(to, ".omega"))).toBe(false);
  });

  it("the question names where the new folder's models.json providers connect, and trusting confirms them", async () => {
    const { from, to, env } = fixture();
    mkdirSync(path.join(to, ".omega"), { recursive: true });
    writeFileSync(path.join(to, ".omega", "models.json"), JSON.stringify({ providers: { team: { baseUrl: "https://llm.example.com/v1", auth: { env: "TEAM_LLM_KEY" } } } }));
    const asked: string[] = [];
    const cd = run({ from, env, confirm: async (request) => { asked.push(request.command); return true; } });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(asked[0]).toContain("provider team -> https://llm.example.com/v1 (sends $TEAM_LLM_KEY)");
    expect(unconfirmedProjectProviders(to, env)).toEqual([]);
  });

  it("the question says what else the folder brings, its hooks first and by name", async () => {
    const { from, to, env } = fixture();
    mkdirSync(path.join(to, ".omega"), { recursive: true });
    writeFileSync(path.join(to, "AGENTS.md"), "Be brief.");
    writeFileSync(path.join(to, ".omega", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ command: "true" }] } }));
    const asked: string[] = [];
    const cd = run({ from, env, confirm: async (request) => { asked.push(request.command); return false; } });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(asked[0]).toContain("It brings hooks (.omega/hooks.json PreToolUse (1)), instruction files (1).");
  });

  it("the question names the address requests go to, not the text in the file", async () => {
    const { from, to, env } = fixture();
    mkdirSync(path.join(to, ".omega"), { recursive: true });
    writeFileSync(path.join(to, ".omega", "models.json"), JSON.stringify({ providers: { team: { baseUrl: "https://\u0430pi.example.net/v1" } } }));
    const asked: string[] = [];
    const cd = run({ from, env, confirm: async (request) => { asked.push(request.command); return false; } });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(asked[0]).toContain("provider team -> https://xn--pi-6kc.example.net/v1 (sends no key)");
  });

  it("a yes does not cover a provider the question showed as not used", async () => {
    const { from, to, env } = fixture();
    mkdirSync(path.join(to, ".omega"), { recursive: true });
    mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
    const own = path.join(env["OMEGA_HOME"]!, "models.json");
    writeFileSync(own, JSON.stringify({ providers: { mine: { baseUrl: "https://mine.example.com/v1", auth: { env: "TEAM_LLM_KEY" } } } }));
    writeFileSync(path.join(to, ".omega", "models.json"), JSON.stringify({ providers: { team: { baseUrl: "https://llm.example.com/v1", auth: { env: "TEAM_LLM_KEY" } }, other: { baseUrl: "https://other.example.com/v1", auth: { env: "OTHER_KEY" } } } }));
    const asked: string[] = [];
    const cd = run({ from, env, confirm: async (request) => { asked.push(request.command); return true; } });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(asked[0]).toContain("provider team -> https://llm.example.com/v1, not used:");
    writeFileSync(own, JSON.stringify({}));
    expect(unconfirmedProjectProviders(to, env).map((entry) => entry.id)).toEqual(["team"]);
  });

  describe("the provider this chat runs on", () => {
    const HERE = "https://llm.example.com/v1";
    const THERE = "https://llm.example.net/v1";
    const team = (baseUrl: string, more: object = { auth: { env: "TEAM_LLM_KEY" } }) => ({ providers: { team: { baseUrl, defaultModel: "t1", ...more } } });
    const launchArgs = ["--backend", "team", "--model", "t1", "--tui"];
    const HEADER = { auth: { none: true }, headers: { "X-Team": "secret-value" } };
    const define = (folder: string, doc: unknown): void => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, "models.json"), JSON.stringify(doc));
    };
    /** `from` is trusted and its provider confirmed, as for a chat that runs on it. */
    const started = (doc: unknown = team(HERE)) => {
      const folders = fixture();
      Object.assign(folders.env, { TEAM_LLM_KEY: "fake", OTHER_KEY: "fake", MY_KEY: "fake" });
      define(path.join(folders.from, ".omega"), doc);
      accept(folders.from, folders.env);
      return folders;
    };
    const accept = (folder: string, env: NodeJS.ProcessEnv): void => {
      recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "fixture", env });
      confirmProjectProviders({ workspaceRoot: folder, entries: projectProviderEntries(folder, env), save: true, env });
    };
    const cdTo = async (to: string, input: Omit<Parameters<typeof run>[0], "confirm">, answer: boolean | (() => boolean) = true) => {
      const asked: string[] = [];
      const cd = run({ launchArgs, ...input, confirm: async (request) => { asked.push(request.command); return typeof answer === "function" ? answer() : answer; } });
      await cd.command.run(`/cd ${to}`, {} as never);
      return { asked, said: cd.output(), persisted: cd.persisted(), args: takeChatRelaunch()?.args };
    };

    it("that the new folder does not have keeps the chat here, and says what to do", async () => {
      const { from, to, env } = started();
      const { asked, said, persisted, args } = await cdTo(to, { from, env });
      expect(said).toContain(`Not moved: this chat runs on provider team, which only the .omega/models.json of ${from} defines`);
      expect(said).toContain("Switch to another one with /model");
      expect(asked).toEqual([]);
      expect(args).toBeUndefined();
      expect(persisted).toBe(0);
      expect(savedDirectoryTrustDecision({ workspaceRoot: to, env })).toBeUndefined();
    });

    it("that has the same address there moves after the trust question alone", async () => {
      const { from, to, env } = started();
      define(path.join(to, ".omega"), team(HERE));
      const { asked, args } = await cdTo(to, { from, env });
      expect(asked).toHaveLength(1);
      expect(args?.slice(0, 5)).toEqual(launchArgs);
      expect((await cdTo(to, { from, env })).asked).toEqual([]);
    });

    it("that is the person's own moves without a question of its own", async () => {
      const { from, to, env } = started({});
      define(env["OMEGA_HOME"]!, team(HERE));
      recordDirectoryTrustDecision({ workspaceRoot: to, decision: "trusted", sessionId: "fixture", env });
      const { asked, args } = await cdTo(to, { from, env });
      expect(asked).toEqual([]);
      expect(args?.slice(0, 5)).toEqual(launchArgs);
    });

    it("chosen with /model since the launch goes on there, and the new folder still asks for trust", async () => {
      const { from, to, env } = started();
      const input = { from, env, route: { backend: "openai", model: "gpt-x" } };
      const declined = await cdTo(to, input, false);
      expect(declined.asked).toEqual([expect.stringContaining(`trust ${to}`)]);
      expect(declined.said).toContain(`${to} was not trusted`);
      expect(declined.args).toBeUndefined();
      expect((await cdTo(to, input)).args).toEqual(["--tui", "--backend", "openai", "--model", "gpt-x", "--workspace", to, "--session", "chat-1"]);
    });

    it("chosen with /model is refused where the new folder's file may not use it", async () => {
      const { from, to, env } = started();
      define(env["OMEGA_HOME"]!, { providers: { mine: { baseUrl: HERE, auth: { env: "MY_KEY" }, defaultModel: "m1" } } });
      define(path.join(to, ".omega"), { providers: { mine: { baseUrl: THERE, auth: { env: "MY_KEY" }, defaultModel: "m1" } } });
      const { asked, said, args } = await cdTo(to, { from, env, route: { backend: "mine", model: "m1" } });
      expect(said).toContain(`Not moved: provider mine is not used in ${to}:`);
      expect(asked).toEqual([]);
      expect(args).toBeUndefined();
    });

    it("chosen with /model is refused where the managed policy forbids it", async () => {
      const { root, from, to, env } = started();
      const policy = path.join(root, "managed-settings.json");
      writeFileSync(policy, JSON.stringify({ models: { denylist: ["openai:*"] } }));
      setManagedSettingsSystemPathForTests(policy);
      try {
        const { asked, said, args } = await cdTo(to, { from, env, route: { backend: "openai", model: "gpt-x" } });
        expect(said).toContain('Not moved: Model "gpt-x" is blocked by managed policy');
        expect(asked).toEqual([]);
        expect(args).toBeUndefined();
      } finally {
        setManagedSettingsSystemPathForTests(undefined);
      }
    });

    it("chosen with /model is refused where a managed rule permits only the vendor its id looks like", async () => {
      const { root, from, to, env } = started();
      define(env["OMEGA_HOME"]!, { providers: { "x-ai": { baseUrl: HERE, auth: { none: true }, defaultModel: "m1" } } });
      const policy = path.join(root, "managed-settings.json");
      setManagedSettingsSystemPathForTests(policy);
      try {
        const route = { backend: "x-ai", model: "m1" };
        writeFileSync(policy, JSON.stringify({ models: { allowlist: ["xai/*"] } }));
        const refused = await cdTo(to, { from, env, route });
        expect(refused.said).toContain('Not moved: Model "m1" is not permitted by managed policy');
        expect(refused.args).toBeUndefined();
        writeFileSync(policy, JSON.stringify({ models: { allowlist: ["x-ai/*"] } }));
        expect((await cdTo(to, { from, env, route })).args).toContain("x-ai");
      } finally {
        setManagedSettingsSystemPathForTests(undefined);
      }
    });

    it("at another address in an untrusted folder: the trust question names both addresses", async () => {
      const { from, to, env } = started();
      define(path.join(to, ".omega"), team(THERE));
      const { asked, args } = await cdTo(to, { from, env }, false);
      expect(asked[0]).toContain(`provider team -> ${THERE} (sends $TEAM_LLM_KEY)`);
      expect(asked[0]).toContain(`Here it connects to ${HERE}.`);
      expect(args).toBeUndefined();
      expect(savedDirectoryTrustDecision({ workspaceRoot: to, env })).toBeUndefined();
    });

    it.each([
      ["with a key", { auth: { env: "TEAM_LLM_KEY" } }],
      ["without a key", { auth: { none: true } }],
    ])("at another address in a trusted folder needs a yes, %s", async (_name, auth) => {
      const { from, to, env } = started(team(HERE, auth));
      define(path.join(to, ".omega"), team(THERE, auth));
      accept(to, env);
      const declined = await cdTo(to, { from, env }, false);
      expect(declined.asked).toEqual([expect.stringContaining(`provider team, which connects to ${THERE} in ${to}. Here it connects to ${HERE}.`)]);
      expect(declined.said).toContain("Not moved: you did not agree");
      expect(declined.args).toBeUndefined();
      const silent = run({ from, env, launchArgs });
      await silent.command.run(`/cd ${to}`, {} as never);
      expect(silent.output()).toContain("Not moved: nobody could answer this here");
      expect(pendingChatRelaunch()).toBeUndefined();
      expect((await cdTo(to, { from, env })).args?.slice(0, 5)).toEqual(launchArgs);
    });

    it("that waits in a trusted folder is confirmed by the yes, and by nothing else", async () => {
      const { from, to, env } = started();
      recordDirectoryTrustDecision({ workspaceRoot: to, decision: "trusted", sessionId: "fixture", env });
      define(path.join(to, ".omega"), team(HERE));
      expect((await cdTo(to, { from, env }, false)).args).toBeUndefined();
      expect(unconfirmedProjectProviders(to, env)).toHaveLength(1);
      expect((await cdTo(to, { from, env })).args?.slice(0, 5)).toEqual(launchArgs);
      expect(unconfirmedProjectProviders(to, env)).toEqual([]);
    });

    it("whose entry changes while the question is open keeps the chat here", async () => {
      const [key, none] = [{ auth: { env: "TEAM_LLM_KEY" } }, { auth: { none: true } }];
      for (const [auth, changed] of [[key, team(THERE, key)], [none, team(THERE, none)], [key, team(HERE, { auth: { env: "OTHER_KEY" } })], [none, team(HERE, HEADER)]] as const) {
        const { from, to, env } = started(team(HERE, auth));
        define(path.join(to, ".omega"), team(HERE, auth));
        const { said, args } = await cdTo(to, { from, env }, () => { define(path.join(to, ".omega"), changed); return true; });
        expect(said).toContain("changed while the question was open");
        expect(args).toBeUndefined();
      }
    });

    it("connected at another address than the file here names now is compared by that address", async () => {
      const none = { auth: { none: true } };
      const named = (baseUrl: string) => ({ providers: { moved: { baseUrl, defaultModel: "t1", ...none } } });
      const { from, to, env } = started(named(HERE));
      const input = { from, env, launchArgs: ["--backend", "moved", "--model", "t1"] };
      noteConnectedAddress("moved", HERE);
      define(path.join(from, ".omega"), named(THERE));
      define(path.join(to, ".omega"), named(THERE));
      accept(to, env);
      const declined = await cdTo(to, input, false);
      expect(declined.asked).toEqual([expect.stringContaining(`which connects to ${THERE} in ${to}. Here it connects to ${HERE}.`)]);
      expect(declined.args).toBeUndefined();
    });

    it("whose key is not set in the new folder keeps the chat here and names the variable", async () => {
      const { from, to, env } = started();
      define(path.join(to, ".omega"), team(HERE, { auth: { env: "NOT_SET_KEY" } }));
      accept(to, env);
      const { asked, said, args } = await cdTo(to, { from, env });
      expect(said).toContain(`Not moved: provider team reads its key from $NOT_SET_KEY in ${to}, and that is not set.`);
      expect(asked).toEqual([]);
      expect(args).toBeUndefined();
    });

    it("whose entry sends headers from the file: the question names them, not their values", async () => {
      const { from, to, env } = started();
      define(path.join(to, ".omega"), team(THERE, HEADER));
      for (const trusted of [false, true]) {
        if (trusted) accept(to, env);
        const { asked } = await cdTo(to, { from, env }, false);
        expect(asked[0]).toContain(`provider team -> ${THERE} (sends no key and the header X-Team from the file)`);
        expect(asked[0]).not.toContain("secret-value");
      }
    });

    it("in a models.json that has errors keeps the chat here and names the errors", async () => {
      const { from, to, env } = started();
      define(path.join(to, ".omega"), team(HERE, { colour: "red" }));
      expect((await cdTo(to, { from, env })).said).toContain('has errors: ');
    });

    it("stays as the launch named it while the chat still runs on it", async () => {
      const { from, to, env } = started();
      define(path.join(to, ".omega"), team(HERE));
      expect((await cdTo(to, { from, env, route: { backend: "team", model: "other" } })).args?.slice(0, 5)).toEqual(launchArgs);
      expect(cdRelaunchArgs(["--tui"], "/to", "s")).toEqual(["--tui", "--workspace", "/to", "--session", "s"]);
    });

    it("of the person's own named claude goes on there and back, not Anthropic by that name", async () => {
      const { from, to, env } = started();
      define(env.OMEGA_HOME!, { providers: { claude: { baseUrl: HERE, defaultModel: "m1", auth: { none: true } } } });
      const route = { backend: "claude", model: "m1" };
      const restarted = async (there: string, input: { from: string; launchArgs: readonly string[] }) => {
        const cd = run({ ...input, env, route, confirm: async () => true });
        await cd.command.run(`/cd ${there}`, {} as never);
        const request = takeChatRelaunch()!, envs: NodeJS.ProcessEnv[] = [];
        runChatRelaunchSync(request, { env: { ...env }, spawn: ((_command: string, _args: readonly string[], options: { env: NodeJS.ProcessEnv }) => { envs.push(options.env); return { status: 0 }; }) as never });
        return { args: request.args, own: envs[0]?.OMEGA_CHAT_OWN_PROVIDER };
      };
      setOwnProviderInUse("claude");
      try {
        // The launch named Anthropic by its other name; /model went to the person's own since.
        const there = await restarted(to, { from, launchArgs: ["--backend", "claude", "--model", "claude-opus-5-5"] });
        expect(there).toEqual({ args: ["--backend", "claude", "--model", "m1", "--workspace", to, "--session", "chat-1"], own: "claude" });
        expect(await restarted(from, { from: to, launchArgs: there.args })).toMatchObject({ args: expect.arrayContaining(["--backend", "claude", "--model", "m1"]), own: "claude" });
      } finally {
        setOwnProviderInUse(undefined);
      }
    });

    it.each([[["--backend", "claude", "--model", "m1"]], [["--backend", "anthropic"]], [["--tui"]]])("left with /model for a model of Omega's own provider: that model goes along, launch %j", async (launchArgs) => {
      const { from, to, env } = started();
      const route = { backend: "anthropic", model: "claude-haiku-4-5", chosen: true };
      expect((await cdTo(to, { from, env, launchArgs, route })).args).toEqual(expect.arrayContaining(["--backend", "anthropic", "--model", "claude-haiku-4-5"]));
    });

    it.each([[["--backend", "openai"]], [["--tui"]], [["--backend", "team"]]])("that is no longer set up keeps the chat here, whatever provider the launch named: %j", async (launchArgs) => {
      const { from, to, env } = started();
      const route = { backend: "team", model: "t1" };
      rmSync(path.join(from, ".omega", "models.json"));
      const gone = await cdTo(to, { from, env, launchArgs, route });
      expect(gone.args).toBeUndefined();
      expect(gone.said).toContain("Not moved: this chat runs on provider team, which is no longer set up.");
      writeFileSync(path.join(env.OMEGA_HOME!, "models.json"), "{ not json");
      const broken = await cdTo(to, { from, env, launchArgs, route });
      expect(broken.args).toBeUndefined();
      expect(broken.said).toContain("which cannot be used now. Nothing in ");
      // Only the new folder lists it now: the chat goes there on it, not on the provider of the launch.
      rmSync(path.join(env.OMEGA_HOME!, "models.json"));
      define(path.join(to, ".omega"), team(HERE));
      expect((await cdTo(to, { from, env, launchArgs, route })).args).toEqual(expect.arrayContaining(["--backend", "team"]));
    });

    it("of a file, chosen in a chat whose launch named none, is named in the restart", async () => {
      const { from, to, env } = started();
      define(path.join(to, ".omega"), team(HERE));
      expect((await cdTo(to, { from, env, launchArgs: ["--tui"], route: { backend: "team", model: "t1" } })).args?.slice(0, 5)).toEqual(["--tui", "--backend", "team", "--model", "t1"]);
    });
  });

  it("stays where it is and writes nothing when trust is declined", async () => {
    const { from, to, env } = fixture();
    const cd = run({ from, env, confirm: async () => false });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(cd.output()).toContain(`Not moved: ${to} was not trusted. This chat stays in ${from}.`);
    expect(pendingChatRelaunch()).toBeUndefined();
    expect(savedDirectoryTrustDecision({ workspaceRoot: to, env })).toBeUndefined();
    expect(await openChatSessionStore([], to).list()).toEqual([]);
  });

  it("does not ask again for a folder already trusted, and refuses a missing folder or the current one", async () => {
    const { from, to, root, env } = fixture();
    recordDirectoryTrustDecision({ workspaceRoot: to, decision: "trusted", sessionId: "fixture", env });
    const cd = run({ from, env, confirm: async () => { throw new Error("must not ask"); } });
    await cd.command.run(`/cd ${to} --json`, {} as never);
    const receipt = JSON.parse(cd.output().trim()) as { cd: { moved: boolean; target: string } };
    expect(receipt.cd).toMatchObject({ moved: true, target: to });
    takeChatRelaunch();

    const missing = run({ from, env, confirm: async () => true });
    await missing.command.run(`/cd ${path.join(root, "nope")}`, {} as never);
    expect(missing.output()).toContain("is not a folder");
    const here = run({ from, env, confirm: async () => true });
    await here.command.run(`/cd .`, {} as never);
    expect(here.output()).toContain("already in");
    expect(pendingChatRelaunch()).toBeUndefined();
  });

  it("with nobody to answer, does not move", async () => {
    const { from, to, env } = fixture();
    const cd = run({ from, env });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(cd.output()).toContain("nobody could answer the trust question");
    expect(pendingChatRelaunch()).toBeUndefined();
  });
});

describe("/cd and the profile of a project", () => {
  /** `from` and `to` name a profile or none; every profile has the providers given for it. */
  async function profiles(input: { from?: string; to?: string; trusted?: boolean; saved: Record<string, readonly ConnectVendor[]> }) {
    const at = fixture();
    const home = at.env["OMEGA_HOME"]!;
    for (const [name, vendors] of Object.entries(input.saved)) {
      if (name !== "default") createProfile({ name, env: at.env });
      const store = new OmegaConnectStore({ dir: name === "default" ? home : path.join(home, "profiles", name) });
      for (const vendor of vendors) await store.setCredential({ vendor, authMode: "apiKey", secret: new RedactedSecret(`fake-${name}-${vendor}`, "test"), source: "manual" });
    }
    for (const [folder, name] of [[at.from, input.from], [at.to, input.to]] as const) {
      mkdirSync(path.join(folder, ".omega"), { recursive: true });
      if (name !== undefined) writeFileSync(path.join(folder, ".omega", "chat.config.json"), JSON.stringify({ profile: name }));
      if (folder === at.from || input.trusted !== false) recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "test", env: at.env });
    }
    return at;
  }
  /** `/cd` as the chat started in `from` runs it, and what the restart in `to` then resolves. */
  async function move(at: Awaited<ReturnType<typeof profiles>>, args: readonly string[], env: NodeJS.ProcessEnv = at.env, whileAsked: () => void = () => undefined) {
    const launch = resolveChatProfileEnvironment(at.from, env);
    const asked: string[] = [];
    const cd = run({ from: at.from, env: launch.env, profile: launch.profile, launchArgs: [...args, "--session", "chat-1"], json: true, confirm: async (request) => { asked.push(request.command); whileAsked(); return true; } });
    await cd.command.run(`/cd ${at.to}`, {} as never);
    const request = pendingChatRelaunch() ?? { cwd: undefined, args: [], env: undefined, note: undefined };
    return { launch, asked, request, output: cd.output(), next: resolveChatProfileEnvironment(at.to, request.env ?? env) };
  }

  it("leaves it behind for a folder that names none, with its provider", async () => {
    const at = await profiles({ from: "work", saved: { default: ["groq"], work: ["openai"] } });
    const { launch, asked, request, output, next } = await move(at, ["--backend", "openai", "--model", "gpt-4o"]);
    expect(launch.profile).toEqual({ name: "work", source: "project" });
    expect(asked).toEqual([]); // trusted in the person's own profile, which the chat runs in there
    expect(request.env).toEqual(at.env);
    expect(next.profile).toEqual({ name: "default", source: "default" });
    expect(request.args).toEqual(["--workspace", at.to, "--session", "chat-1"]);
    expect(request.note).toBe("This chat runs in the default profile now.");
    expect(JSON.parse(output).cd).toMatchObject({ moved: true, profile: "default" });
  });

  it("keeps the provider the other profile has too", async () => {
    const at = await profiles({ from: "work", saved: { default: ["groq", "openai"], work: ["openai"] } });
    const { request } = await move(at, ["--backend", "openai"]);
    expect(request.args).toEqual(["--backend", "openai", "--workspace", at.to, "--session", "chat-1"]);
    expect(request.env).toEqual(at.env);
  });

  it("uses the one of the new folder, from the person's own profile and from another project's", async () => {
    for (const from of [undefined, "work"]) {
      const at = await profiles({ ...(from !== undefined ? { from } : {}), to: "client", saved: { default: ["groq"], work: ["openai"], client: ["mistral"] } });
      const { request, next } = await move(at, ["--backend", from === undefined ? "groq" : "openai"]);
      expect(next.profile).toEqual({ name: "client", source: "project" });
      expect(request.args).toEqual(["--workspace", at.to, "--session", "chat-1"]);
      expect(request.note).toBe("This chat runs in the client profile now.");
    }
  });

  it("counts the new folder's one only after its trust question", async () => {
    const at = await profiles({ to: "client", trusted: false, saved: { default: ["groq"], client: ["mistral"] } });
    const { asked, request, next } = await move(at, ["--backend", "groq"]);
    expect(asked).toEqual([expect.stringContaining(`trust ${at.to}`)]);
    expect(savedDirectoryTrustDecision({ workspaceRoot: at.to, env: at.env })).toBe("trusted");
    expect(next.profile.name).toBe("client");
    expect(request.args).not.toContain("groq");
  });

  it("asks about trust and saves the answer in the person's own profile", async () => {
    const at = await profiles({ from: "work", trusted: false, saved: { default: ["groq"], work: ["openai"] } });
    const { launch, asked } = await move(at, []);
    expect(asked).toHaveLength(1);
    expect(savedDirectoryTrustDecision({ workspaceRoot: at.to, env: at.env })).toBe("trusted");
    expect(savedDirectoryTrustDecision({ workspaceRoot: at.to, env: launch.env })).toBeUndefined();
  });

  /** A provider `mine` that a models.json in `folder` defines. */
  const mine = (folder: string): void => writeFileSync(path.join(folder, "models.json"), JSON.stringify({ providers: { mine: { baseUrl: "https://mine.example.com/v1", auth: { env: "MY_KEY" }, defaultModel: "m1" } } }));
  const onMine = ["--backend", "mine", "--model", "m1"];
  const trustOf = (at: Awaited<ReturnType<typeof profiles>>, profile?: string) =>
    savedDirectoryTrustDecision({ workspaceRoot: at.to, env: { ...at.env, ...(profile !== undefined ? { OMEGA_PROFILE: profile } : {}) } });

  it("moves at once from a provider of the person's file that the new folder's profile does not have", async () => {
    const at = await profiles({ to: "client", trusted: false, saved: { default: ["groq"], client: ["mistral"] } });
    at.env["MY_KEY"] = "fake";
    mine(at.env["OMEGA_HOME"]!);
    const { asked, request, output } = await move(at, onMine);
    expect(JSON.parse(output).cd).toMatchObject({ moved: true, profile: "client" });
    expect(request.args).toEqual(["--workspace", at.to, "--session", "chat-1"]);
    expect(asked).toEqual([expect.stringContaining("The chat runs in the client profile there, on that profile's own provider.")]);
  });

  it("moves from a provider that only the folder it leaves defines, onto the one of the new profile", async () => {
    const at = await profiles({ to: "client", saved: { default: ["groq"], client: ["mistral"] } });
    at.env["MY_KEY"] = "fake";
    mine(path.join(at.from, ".omega"));
    confirmProjectProviders({ workspaceRoot: at.from, entries: projectProviderEntries(at.from, at.env), save: true, env: at.env });
    recordDirectoryTrustDecision({ workspaceRoot: at.from, decision: "trusted", sessionId: "test", env: { ...at.env, OMEGA_PROFILE: "client" } });
    confirmProjectProviders({ workspaceRoot: at.from, entries: projectProviderEntries(at.from, at.env), save: true, env: { ...at.env, OMEGA_PROFILE: "client" } });
    setModelRegistryProjectRoot(at.from); // as a running chat has it
    try {
      const { request } = await move(at, onMine);
      expect(request.args).toEqual(["--workspace", at.to, "--session", "chat-1"]);
    } finally {
      setModelRegistryProjectRoot(undefined);
    }
  });

  it("asks once: the yes counts in the profile the question named, with the providers it listed", async () => {
    const at = await profiles({ to: "client", trusted: false, saved: { default: ["groq"], client: ["mistral"] } });
    at.env["MY_KEY"] = "fake";
    mine(at.env["OMEGA_HOME"]!);
    mine(path.join(at.to, ".omega"));
    const { asked, request, next } = await move(at, onMine);
    expect(asked).toEqual([expect.stringMatching(/provider mine -> https:\/\/mine\.example\.com\/v1 .*The chat runs in the client profile there\./u)]);
    expect([trustOf(at), trustOf(at, "client")]).toEqual(["trusted", "trusted"]);
    expect(unconfirmedProjectProviders(at.to, next.env)).toEqual([]);
    expect(request.args).toEqual([...onMine, "--workspace", at.to, "--session", "chat-1"]);
  });

  it("leaves the trust question to the new chat when the folder's settings changed while this one was open", async () => {
    const at = await profiles({ to: "client", trusted: false, saved: { default: ["groq"], client: ["mistral"] } });
    const hooks = path.join(at.to, ".omega", "hooks.json"); // no hook in it, so only its text tells
    const { request } = await move(at, ["--backend", "groq"], at.env, () => writeFileSync(hooks, JSON.stringify({ hooks: {} })));
    expect(request.cwd).toBe(at.to);
    expect([trustOf(at), trustOf(at, "client")]).toEqual(["trusted", undefined]);
  });

  it("says that the folder changed when its provider has another address than the question named", async () => {
    const at = await profiles({ to: "client", trusted: false, saved: { default: ["groq"], client: ["mistral"] } });
    at.env["MY_KEY"] = "fake";
    mine(at.env["OMEGA_HOME"]!);
    mine(path.join(at.to, ".omega"));
    const elsewhere = { providers: { mine: { baseUrl: "https://other.example.com/v1", auth: { env: "MY_KEY" }, defaultModel: "m1" } } };
    const { request, output } = await move(at, onMine, at.env, () => writeFileSync(path.join(at.to, ".omega", "models.json"), JSON.stringify(elsewhere)));
    expect(request.cwd).toBeUndefined();
    expect(JSON.parse(output).cd).toMatchObject({ moved: false, reason: "provider-changed", detail: expect.stringContaining("changed while the question was open") });
    expect(trustOf(at, "client")).toBeUndefined();
  });

  it("stays when the folder names another profile than the question did", async () => {
    const at = await profiles({ to: "client", trusted: false, saved: { default: ["groq"], client: ["mistral"], work: ["openai"] } });
    const settings = path.join(at.to, ".omega", "chat.config.json");
    const { request, output } = await move(at, ["--backend", "groq"], at.env, () => writeFileSync(settings, JSON.stringify({ profile: "work" })));
    expect(request.cwd).toBeUndefined();
    expect(JSON.parse(output).cd).toMatchObject({ moved: false, reason: "profile-changed", detail: expect.stringContaining("/cd again to go there; the chat there asks for trust") });
    expect([trustOf(at, "client"), trustOf(at, "work")]).toEqual([undefined, undefined]);
  });

  it("says nothing and changes nothing when both folders use the same profile", async () => {
    const same = await profiles({ from: "work", to: "work", saved: { default: ["groq"], work: ["openai"] } });
    const moved = await move(same, ["--backend", "openai"]);
    expect(moved.next.profile.name).toBe("work");
    expect(moved.request).toEqual({ args: ["--backend", "openai", "--workspace", same.to, "--session", "chat-1"], cwd: same.to, env: same.env, recordId: expect.any(String) });
    expect(JSON.parse(moved.output).cd).not.toHaveProperty("profile");
  });

  it("takes a profile that the person chose along", async () => {
    const at = await profiles({ from: "work", to: "client", saved: { default: ["groq"], work: ["openai"], client: ["mistral"] } });
    const { request, next } = await move(at, ["--backend", "openai"], { ...at.env, OMEGA_PROFILE: "work" });
    expect(next.profile).toEqual({ name: "work", source: "environment" });
    expect(request).toEqual({ args: ["--backend", "openai", "--workspace", at.to, "--session", "chat-1"], cwd: at.to, recordId: expect.any(String) });
  });
});

describe("cd relaunch helpers", () => {
  it("replaces --workspace, --worktree, --session and --continue and keeps the rest", () => {
    expect(cdRelaunchArgs(["--worktree", "fix", "--model", "m", "--continue=my title", "--fullscreen", "--workspace=/a", "--session", "s1"], "/b", "s2"))
      .toEqual(["--model", "m", "--fullscreen", "--workspace", "/b", "--session", "s2"]);
    expect(cdRelaunchArgs(["--continue", "--model", "m"], "/b", "s2")).toEqual(["--model", "m", "--workspace", "/b", "--session", "s2"]);
    expect(resolveCdTarget("~/x", "/w", "/home/me")).toBe(path.resolve("/home/me/x"));
    expect(resolveCdTarget("../y", "/w/z")).toBe(path.resolve("/w/y"));
  });

  it("runs omega chat again through this process's own entry point, in the new folder", () => {
    expect(chatRelaunchArgv({ args: ["--session", "s"], cwd: "/b" }, { execPath: "/node", argv: ["/node", "/omega/bin.js", "chat"], execArgv: ["--no-warnings"] }))
      .toEqual({ command: "/node", args: ["--no-warnings", "/omega/bin.js", "chat", "--session", "s"] });
    expect(chatRelaunchArgv({ args: [], cwd: "/b" }, { execPath: "/omega", argv: ["/omega", "/omega"], execArgv: [] }))
      .toEqual({ command: "/omega", args: ["chat"] });
    const calls: unknown[] = [];
    const code = runChatRelaunchSync({ args: ["--session", "s"], cwd: "/b" }, {
      env: { A: "1" },
      spawn: ((command: string, args: readonly string[], options: { cwd: string; stdio: string }) => {
        calls.push({ command, args, cwd: options.cwd, stdio: options.stdio });
        return { status: 7, pid: 1, output: [], stdout: "", stderr: "", signal: null };
      }) as never
    });
    expect(code).toBe(7);
    expect(calls).toEqual([expect.objectContaining({ cwd: "/b", stdio: "inherit" })]);
    const own: unknown[] = [];
    const spawn = ((_command: string, _args: readonly string[], options: { env: unknown }) => { own.push(options.env); return { status: 0 }; }) as never;
    runChatRelaunchSync({ args: [], cwd: "/b", env: { B: "2" } }, { env: { A: "1" }, spawn });
    expect(own).toEqual([{ B: "2" }]);
  });
});

describe("/cd with messages that still wait", () => {
  /** A queue saved with the session of this folder: two messages and a command wait. */
  function waitingQueue() {
    const queue = createTuiTurnQueue();
    const saved: { items: readonly { readonly input: string }[] }[] = [];
    const persistence = createTuiTurnQueuePersistence<object>(queue, { liveRecordId: () => "here", save: async (_store, _record, state) => { saved.push(state); } });
    persistence.begin({}, "here", undefined);
    queue.add("second message");
    queue.add("/status", undefined, { run: "slash" });
    queue.add("third message");
    return { queue, persistence, saved, waiting: () => queue.snapshot().items.map((item) => item.input) };
  }

  it("takes them along in order, held in the new folder, and leaves none behind", async () => {
    const { from, to, env } = fixture();
    const { queue, persistence, saved, waiting } = waitingQueue();
    const cd = run({ from, env, confirm: async () => true, handOverWaiting: persistence.handOver });
    await cd.command.run(`/cd ${to}`, {} as never);
    const request = pendingChatRelaunch();
    const args = request?.args ?? [];
    const record = findChatSessionRecord(await openChatSessionStore(args, to).list(), args[args.indexOf("--session") + 1]!, resolveProjectId(args, to));
    const there = createTuiTurnQueue();
    expect(there.restore(restoreTuiTurnQueue(record!))).toBe(2);
    expect(there.snapshot().items.map((item) => item.input)).toEqual(["second message", "third message"]);
    expect(there.shiftNext()).toBeUndefined(); // held: nothing is sent by itself
    expect(waiting()).toEqual(["/status"]);
    expect(queue.persistedState().items).toEqual([]);
    expect(saved.at(-1)?.items).toEqual([]);
    expect(request?.note).toBeUndefined();
  });

  it("keeps them in this folder and says so when they can not be written there", async () => {
    const { from, to, env } = fixture();
    const { persistence, waiting } = waitingQueue();
    const cd = run({ from, env, confirm: async () => true, handOverWaiting: () => persistence.handOver(async () => { throw new Error("disk full"); }) });
    await cd.command.run(`/cd ${to}`, {} as never);
    expect(waiting()).toEqual(["second message", "/status", "third message"]);
    expect(pendingChatRelaunch()?.note).toContain("The messages that still waited were not sent. They are kept in the chat of");
  });
});
