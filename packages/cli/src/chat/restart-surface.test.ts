import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pendingChatRelaunch, takeChatRelaunch } from "./chat-relaunch.js";
import {
  CHAT_RESTART_ENV,
  readRestartNote,
  restartValue,
  writeRestartNote,
} from "./restart-note.js";
import {
  createRestartSlashCommand,
  restartArgs,
  RUNNING_VERSION,
  typedChatArgs,
  type RestartSlashCommandInput,
} from "./restart-surface.js";
import { scheduledLineRefusal } from "./scheduler.js";
import { rememberStartCommand } from "./restart-surface.js";
import { createUpdateWatch } from "./update-watch.js";

const roots: string[] = [];
afterEach(() => {
  takeChatRelaunch();
  rememberStartCommand(undefined);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function scratch(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-restart-"));
  roots.push(root);
  return root;
}

interface RestartFixture {
  run: (line?: string) => Promise<void>;
  output: () => string;
  env: NodeJS.ProcessEnv;
  command: string;
  notes: () => readonly string[];
}

function fixture(overrides: Partial<RestartSlashCommandInput> = {}): RestartFixture {
  const root = scratch();
  const env: NodeJS.ProcessEnv = { OMEGA_HOME: path.join(root, "home") };
  const command = path.join(root, "omega.cjs");
  writeFileSync(command, "");
  let out = "";
  const slash = createRestartSlashCommand<unknown>({
    io: {
      env,
      stdout: {
        write: (text: string) => {
          out += text;
          return true;
        },
      },
    } as RestartSlashCommandInput["io"],
    json: false,
    isTty: true,
    workspaceRoot: root,
    getSessionId: () => "chat-1",
    getMode: () => "default",
    getRoute: () => undefined,
    runningTasks: () => 0,
    persistCurrent: async () => ({ saved: true }),
    startCommand: () => command,
    typedArgs: () => ["--backend", "echo"],
    env,
    ...overrides,
  });
  const dir = path.join(root, "home", "restart");
  return {
    run: (line = "/restart") => Promise.resolve(slash.run(line, {} as never)).then(() => undefined),
    output: () => out,
    env,
    command,
    notes: () => (existsSync(dir) ? readdirSync(dir) : []),
  };
}

describe("/restart", () => {
  it.each(["free", "pinned", undefined] as const)(
    "tells the new chat of /model auto: %s",
    async (auto) => {
      await fixture({ autoModel: () => auto }).run();
      expect(pendingChatRelaunch()?.autoModel).toBe(auto);
    },
  );

  it("saves the chat, writes a private note and asks for the hand-off to the install's command", async () => {
    let saved = 0;
    const f = fixture({
      persistCurrent: async () => {
        saved += 1;
        return { saved: true };
      },
    });
    await f.run();
    expect(saved).toBe(1);
    const request = pendingChatRelaunch();
    expect(request?.restart?.command).toBe(f.command);
    expect(request?.args).toEqual([
      "--backend",
      "echo",
      "--workspace",
      path.dirname(f.command),
      "--session",
      "chat-1",
    ]);
    const [name] = f.notes();
    expect(statSync(path.join(f.env["OMEGA_HOME"]!, "restart", name!)).mode & 0o777).toBe(0o600);
    const env = { ...f.env, [CHAT_RESTART_ENV]: request!.restart!.note };
    expect(readRestartNote(env)).toEqual({
      sessionId: "chat-1",
      fromVersion: RUNNING_VERSION,
      mode: "default",
    });
    expect(env[CHAT_RESTART_ENV]).toBeUndefined();
    expect(f.notes()).toEqual([]);
  });

  it.each([
    ["a task runs", { runningTasks: () => 2 }, "2 tasks are still running"],
    [
      "the chat cannot be saved",
      { persistCurrent: async () => ({ saved: false, warning: "the store is busy" }) },
      "this chat could not be saved (the store is busy). Nothing has changed.",
    ],
    [
      "another window removed what this one still shows",
      { persistCurrent: async () => ({ saved: false, changedElsewhere: true }) },
      "To keep both, type /fork on an empty line and then /restart: this window goes on as a chat of its own. To use the saved chat instead, close this window and open the chat again.",
    ],
    [
      "another window deleted the chat",
      {
        persistCurrent: async () => ({
          saved: false,
          changedElsewhere: true,
          deletedElsewhere: true,
        }),
      },
      "only this window still has it. To keep it, type /fork on an empty line and then /restart: this window goes on as a chat of its own.\n",
    ],
    [
      "saving throws",
      {
        persistCurrent: async () => {
          throw new Error("disk full");
        },
      },
      "this chat could not be saved (disk full)",
    ],
    ["there is no terminal", { isTty: false }, "this chat does not run in a terminal"],
    [
      "the command is gone",
      { startCommand: () => "/nowhere/omega" },
      "/nowhere/omega is missing or cannot be run",
    ],
    [
      "the command is not known",
      { startCommand: () => undefined },
      "could not find its own command",
    ],
  ] as ReadonlyArray<readonly [string, Partial<RestartSlashCommandInput>, string]>)(
    "stays open when %s, and says why",
    async (_name, overrides, text) => {
      const f = fixture(overrides);
      await f.run();
      expect(pendingChatRelaunch()).toBeUndefined();
      expect(f.output()).toContain("Not restarted: ");
      expect(f.output()).toContain(text);
      expect(f.notes()).toEqual([]);
    },
  );

  it("tells the new chat that another window had changed this one", async () => {
    const f = fixture({ persistCurrent: async () => ({ saved: true, changedElsewhere: true }) });
    await f.run();
    const note = readRestartNote({
      ...f.env,
      [CHAT_RESTART_ENV]: pendingChatRelaunch()!.restart!.note,
    });
    expect(note?.changedElsewhere).toBe(true);
  });

  it("knows the install's command from the moment the chat opened, when npm has removed the files it runs from", async () => {
    const f = fixture({ startCommand: undefined });
    const prefix = scratch();
    mkdirSync(path.join(prefix, "bin"));
    symlinkSync(f.command, path.join(prefix, "bin", "omega"));
    createUpdateWatch({
      cwd: prefix,
      env: f.env,
      method: { kind: "npm-registry", packageName: "@future-agi/omega", version: "1.0.0", prefix },
    });
    await f.run();
    expect(f.output()).not.toContain("Not restarted");
    expect(pendingChatRelaunch()?.restart?.command).toBe(path.join(prefix, "bin", "omega"));
  });

  it("tells the new chat what the spend cap has counted, never less, and not in the file", async () => {
    const f = fixture({ spentUsd: () => 0.0123456789012 });
    await f.run();
    const value = pendingChatRelaunch()!.restart!.note;
    const note = readRestartNote({ ...f.env, [CHAT_RESTART_ENV]: value });
    expect(note).toMatchObject({ sessionId: "chat-1", mode: "default", spentUsd: 0.012345679 });
    for (const spent of [0, 1e-7, 2, 123456.5]) {
      const name = writeRestartNote(f.env, { sessionId: "s", fromVersion: "1", spentUsd: 9 });
      expect(
        readRestartNote({ ...f.env, [CHAT_RESTART_ENV]: restartValue(name, undefined, spent) })
          ?.spentUsd,
      ).toBe(spent);
    }
    const none = writeRestartNote(f.env, { sessionId: "s", fromVersion: "1", spentUsd: 9 });
    expect(readRestartNote({ ...f.env, [CHAT_RESTART_ENV]: none })?.spentUsd).toBeUndefined();
  });

  it.each(["/restart --help", "/restart -h", "/restart help"])(
    "explains itself instead of restarting on %s",
    async (line) => {
      const f = fixture();
      await f.run(line);
      expect(pendingChatRelaunch()).toBeUndefined();
      expect(f.output()).toContain("starts Omega again on this chat");
    },
  );

  it.each([
    ["/restart cancel", "Omega was not waiting to restart"],
    ["/restart fix the login page", "the text after /restart would be lost"],
  ])("in line mode does not restart on %s, and says why", async (line, text) => {
    const f = fixture();
    await f.run(line);
    expect(pendingChatRelaunch()).toBeUndefined();
    expect(f.output()).toContain(text);
  });

  it("stays open when its note cannot be written", async () => {
    const f = fixture();
    writeFileSync(f.env["OMEGA_HOME"]!, "a file where the folder should be");
    await f.run();
    expect(pendingChatRelaunch()).toBeUndefined();
    expect(f.output()).toContain("Omega cannot write to its folder");
  });

  it("does not carry over full access that was turned on inside the chat, and says so in the note", async () => {
    let mode: ReturnType<RestartSlashCommandInput["getMode"]> = "default";
    const f = fixture({ getMode: () => mode });
    mode = "full-access";
    await f.run();
    const request = pendingChatRelaunch()!;
    expect(request.args.join(" ")).not.toMatch(/full-access|yolo/u);
    expect(readRestartNote({ ...f.env, [CHAT_RESTART_ENV]: request.restart!.note })).toMatchObject({
      mode: "default",
      fullAccessEnded: true,
    });
  });

  it("does not run from a scheduled prompt", () => {
    expect(scheduledLineRefusal("/restart")).toContain("(/restart) did not run");
  });
});

describe("the arguments of the new chat", () => {
  const now = { sessionId: "s2", workspace: "/w", fullAccess: false };
  it("keeps what the person typed, without what belongs to the first launch only", () => {
    expect(
      restartArgs(
        [
          "--backend",
          "openai",
          "--continue",
          "old title",
          "--image",
          "a.png",
          "--workspace=/old",
          "--session",
          "s1",
          "--onboarding",
          "--fullscreen",
          "--cost-budget-usd",
          "5",
        ],
        now,
      ),
    ).toEqual([
      "--backend",
      "openai",
      "--fullscreen",
      "--cost-budget-usd",
      "5",
      "--workspace",
      "/w",
      "--session",
      "s2",
    ]);
  });
  it("does not send the first message a second time", () => {
    expect(restartArgs(["--backend", "echo", "fix the build"], now)).toEqual([
      "--backend",
      "echo",
      "--workspace",
      "/w",
      "--session",
      "s2",
    ]);
  });
  it("names the provider, model and profile that were changed in the chat", () => {
    expect(
      restartArgs(["--model", "a", "--permission-profile", "wide"], {
        ...now,
        route: { backend: "openai", model: "b" },
        profile: "readonly",
      }),
    ).toEqual([
      "--backend",
      "openai",
      "--model",
      "b",
      "--permission-profile",
      "readonly",
      "--workspace",
      "/w",
      "--session",
      "s2",
    ]);
  });
  it("keeps a full-access flag only while the chat still has full access", () => {
    expect(restartArgs(["--yolo"], { ...now, fullAccess: true })).toContain("--yolo");
    for (const flag of ["--yolo", "--full-access", "--dangerously-allow-all-tools"])
      expect(restartArgs([flag], now)).not.toContain(flag);
  });
  it("reads them from the command line of omega chat and of bare omega", () => {
    expect(typedChatArgs(["chat", "--plain"])).toEqual(["--plain"]);
    expect(typedChatArgs(["--plain"])).toEqual(["--plain"]);
  });
});

describe("the route a chat left", () => {
  const m1 = { backend: "claude", model: "m1" };
  const launched = async (automatic: boolean): Promise<typeof import("./restart-surface.js")> => {
    vi.resetModules();
    const surface = await import("./restart-surface.js");
    surface.rememberLaunchRoute(m1, automatic);
    return surface;
  };

  it("is measured from the launch, also when /model was quicker than the commands of the chat", async () => {
    const surface = await launched(false);
    const moved = { backend: "anthropic", model: "claude-haiku-4-5" };
    surface.createRestartSlashCommand({ getRoute: () => moved, getMode: () => "default" } as never);
    expect(surface.leftLaunchRoute(moved)).toBe(true);
    expect(surface.leftLaunchRoute(m1)).toBe(false);
  });

  it("does not count the model that automatic choice took, but counts another provider", async () => {
    const surface = await launched(false);
    expect(surface.leftLaunchRoute({ ...m1, model: "m2" })).toBe(true);
    expect(surface.leftLaunchRoute({ ...m1, model: "m2" }, true)).toBe(false);
    expect(surface.leftLaunchRoute({ backend: "anthropic", model: "m2" }, true)).toBe(true);
  });

  it("is the model itself once automatic choice of the launch is off", async () => {
    const surface = await launched(true);
    expect(surface.leftLaunchRoute(m1, true)).toBe(false);
    expect(surface.leftLaunchRoute(m1)).toBe(true);
  });
});

describe("the restart note", () => {
  const plant = (env: NodeJS.ProcessEnv, name: string, note: unknown): string => {
    const dir = path.join(env["OMEGA_HOME"]!, "restart");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, name), typeof note === "string" ? note : JSON.stringify(note));
    return path.join(dir, name);
  };
  const NAME = "a".repeat(32);
  const good = { sessionId: "s", fromVersion: "1.0.0" };

  it("cannot raise the permission mode: the file has none, and full access is not a value the variable takes", () => {
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: scratch() };
    plant(env, NAME, { ...good, mode: "full-access", fullAccess: true });
    expect(readRestartNote({ ...env, [CHAT_RESTART_ENV]: restartValue(NAME, "plan") })).toEqual({
      ...good,
      mode: "plan",
    });
    plant(env, NAME, good);
    expect(readRestartNote({ ...env, [CHAT_RESTART_ENV]: `${NAME}.full-access` })).toBeUndefined();
  });

  it("is ignored without the variable, when it is old, broken, or outside its folder", () => {
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: scratch() };
    const file = plant(env, NAME, good);
    expect(readRestartNote(env)).toBeUndefined();
    const old = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(file, old, old);
    expect(readRestartNote({ ...env, [CHAT_RESTART_ENV]: NAME })).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    plant(env, NAME, "{");
    expect(readRestartNote({ ...env, [CHAT_RESTART_ENV]: NAME })).toBeUndefined();
    writeFileSync(path.join(env["OMEGA_HOME"]!, "x"), JSON.stringify(good));
    expect(readRestartNote({ ...env, [CHAT_RESTART_ENV]: "../x" })).toBeUndefined();
    expect(existsSync(path.join(env["OMEGA_HOME"]!, "x"))).toBe(true);
  });

  it("is deleted by the next chat of any kind when its restart was stopped, but not while it can still be read", () => {
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: scratch() };
    const waiting = plant(env, NAME, good);
    const stopped = [plant(env, "b".repeat(32), good), plant(env, "c".repeat(32), good)];
    const old = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(stopped[0]!, old, old);
    expect(readRestartNote(env)).toBeUndefined();
    expect([waiting, ...stopped].map((file) => existsSync(file))).toEqual([true, false, true]);
    utimesSync(stopped[1]!, old, old);
    readRestartNote({ ...env, [CHAT_RESTART_ENV]: writeRestartNote(env, good) });
    expect([waiting, ...stopped].map((file) => existsSync(file))).toEqual([true, false, false]);
  });
});
