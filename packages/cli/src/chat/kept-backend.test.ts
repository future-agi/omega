import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

const startedWith = async (value: string | undefined) => {
  vi.stubEnv("OMEGA_CHAT_KEPT_BACKEND", value);
  vi.resetModules();
  return import("./kept-backend.js");
};
const MARKED = { keptBackend: true };
const ON_GROQ = ["--backend", "groq", "--model", "m"];

describe("the provider that nobody typed for a chat", () => {
  it("is the person's own word only in a chat they started themselves", async () => {
    expect((await startedWith(undefined)).typedBackend("groq")).toBe("groq");
    expect((await startedWith("1")).typedBackend("groq")).toBeUndefined();
  });

  it("is marked when the person did not name it, also after a second move", async () => {
    const own = await startedWith(undefined);
    expect(own.keptBackendOf(["--backend", "openai"], ON_GROQ)).toEqual(MARKED);
    expect(own.keptBackendOf([], ON_GROQ)).toEqual(MARKED);
    expect(own.keptBackendOf(["--backend=groq"], ["--backend=groq"])).toEqual({});
    expect(own.keptBackendOf(ON_GROQ, ["--model", "m"])).toEqual({});
    const moved = await startedWith("1");
    expect(moved.keptBackendOf(ON_GROQ, ON_GROQ)).toEqual(MARKED);
    expect(moved.withKeptBackend({ A: "1" }, true)).toEqual({
      A: "1",
      OMEGA_CHAT_KEPT_BACKEND: "1",
    });
    expect(moved.withKeptBackend({ A: "1" }, false)).toEqual({ A: "1" });
  });

  it("is not the person's own word when a start without --backend gets the saved one", async () => {
    const own = await startedWith(undefined);
    expect(own.startedWithArgs(ON_GROQ)).toEqual(ON_GROQ);
    expect(own.typedBackend("groq")).toBe("groq");
    expect(own.startedWithArgs(["--model", "m"])).toEqual(["--model", "m"]);
    // The full screen hands the filled-in arguments to its chat.
    own.startedWithArgs(ON_GROQ);
    expect(own.typedBackend("groq")).toBeUndefined();
    expect(own.keptBackendOf(ON_GROQ, ON_GROQ)).toEqual(MARKED);
  });

  it.each(["the full screen", "line mode"])(
    "is not the person's own word when a start of %s got it from the saved settings",
    async (where) => {
      const root = mkdtempSync(path.join(os.tmpdir(), "omega-kept-"));
      try {
        const workspace = path.join(root, "work");
        mkdirSync(path.join(workspace, ".omega"), { recursive: true });
        writeFileSync(
          path.join(workspace, ".omega", "chat.config.json"),
          JSON.stringify({ backend: "groq", model: "m" }),
        );
        const env = { HOME: root, OMEGA_HOME: path.join(root, ".omega"), CI: "true" };
        const { typedBackend } = await startedWith(undefined);
        const start = async (...typed: string[]): Promise<void> => {
          const args = [...typed, "--workspace", workspace];
          if (where === "line mode") {
            const { resolveChatStartupRuntime } = await import("./startup-runtime.js");
            await resolveChatStartupRuntime(args, { workspace, env, isTty: false });
          } else {
            const { prepareChatTuiLaunch } = await import("./tui/entry.js");
            const io = { env, workspace };
            const launch = await prepareChatTuiLaunch(args, io, { skipOsc11Probe: true });
            launch.disposeRejectionHandler();
          }
        };
        await start("--backend", "groq");
        expect(typedBackend("groq")).toBe("groq");
        await start();
        expect(typedBackend("groq")).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it.each([
    ["--backend", ["--backend", "groq"], true],
    ["--model", ["--model", "groq/m"], true],
    ["neither", ["--session", "one"], false],
    ["--model auto", ["--model", "auto"], false],
  ])("the start says by %s where the chat goes: %s", async (_name, args, chosen) => {
    const own = await startedWith(undefined);
    own.startedWithArgs(args);
    own.startedWithArgs(ON_GROQ); // filled in, as the full screen hands them to its chat
    expect(own.isChosenStart("groq")).toBe(chosen);
    // The next chat of /cd or /restart: nobody typed what it starts with.
    const next = await startedWith("1");
    next.startedWithArgs(ON_GROQ);
    expect(next.isChosenStart("groq")).toBe(false);
  });

  it("holds automatic choice only when its key was not refused", async () => {
    const { automaticPin } = await startedWith("1");
    expect(automaticPin("groq", new Set())).toBe("groq");
    expect(automaticPin("claude", new Set(["anthropic"]))).toBeUndefined();
    expect(automaticPin("team-key", new Set(["team-key"]))).toBeUndefined();
    expect(automaticPin(undefined, new Set(["groq"]))).toBeUndefined();
  });

  it("is read once, and nothing the chat runs inherits the mark", async () => {
    await startedWith("1");
    expect(process.env.OMEGA_CHAT_KEPT_BACKEND).toBeUndefined();
  });
});
