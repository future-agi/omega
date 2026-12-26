/** What stands before the first screen of a chat on Windows, and that no way into a chat goes past it. */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const steps = vi.hoisted((): string[] => []);
vi.mock("../user-data-migration-probe.js", async (original) => ({
  ...(await original<typeof import("../user-data-migration-probe.js")>()),
  shouldStepAsideForChatFastBoot: () => (steps.push("looks into the folder"), true),
}));
vi.mock("../own-programs.js", async (original) => {
  const own = await original<typeof import("../own-programs.js")>();
  return {
    ...own,
    askTrustOfFolder: (ask: (folder: string) => boolean, chat?: boolean) => {
      steps.push(chat === true ? "asks for trust in a chat" : "asks for trust");
      own.askTrustOfFolder(ask, chat);
    },
  };
});
const { canLeadAway } = await import("./far-start.js");
const { recordDirectoryTrustDecision } = await import("./directory-trust.js");
const { tryRunFastCommand } = await import("../cli-fast-dispatch.js");
const { savedChatModel } = await import("../welcome.js");

let folder = "";
const put = (name: string, text = "x\n"): void => {
  mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
  writeFileSync(path.join(folder, name), text);
};
const link = (name: string, to: string): void => {
  mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
  symlinkSync(to, path.join(folder, name));
};
beforeEach(() => {
  folder = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-far-start-")));
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  steps.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("the quick start of a chat on Windows", () => {
  it.each(["AGENTS.md", ".omega", ".omega/chat.config.json", ".cursor/rules/web.md"])(
    "leaves a folder to the question when %s is a link to somewhere else",
    (name) => {
      link(name, "/on-server/x");
      expect(canLeadAway(folder)).toBe(true);
    },
  );

  it("does not step aside for links that stay in the folder, or that no start follows", () => {
    put("CLAUDE.md");
    put("docs/agents.md");
    link("AGENTS.md", "CLAUDE.md");
    link("GEMINI.md", "docs/agents.md");
    link("assets", "/on-server/x");
    expect(canLeadAway(folder)).toBe(false);
  });

  it.each([
    [
      "with another link on the way",
      () => (link("docs", "/on-server/x"), link("AGENTS.md", "docs/a.md")),
    ],
    ["to a folder, which can hold more of them", () => (put("conf/x"), link(".omega", "conf"))],
    ["out of the folder", () => link("AGENTS.md", "../a.md")],
  ])("steps aside for a link %s", (_how, make) => {
    make();
    expect(canLeadAway(folder)).toBe(true);
  });

  it("leaves what lies in a worktree to the chat that opens it", () => {
    link(".omega/worktrees/one/AGENTS.md", "/on-server/x");
    expect(canLeadAway(folder)).toBe(false);
    expect(canLeadAway(path.join(folder, ".omega/worktrees/one"))).toBe(true);
    link(".omega/worktrees/two", "/on-server/x");
    expect(canLeadAway(folder)).toBe(true);
  });

  it("does not read the settings of such a folder for the welcome of bare `omega`", async () => {
    const load = vi.fn(() => ({ backend: "openai", model: "m" }));
    expect(await savedChatModel(load, folder, async () => true)).toEqual({
      backend: "openai",
      model: "m",
    });
    link(".omega", "/on-server/x");
    expect(await savedChatModel(load, folder, async () => true)).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("looks at nothing in such a folder, and switches the check of programs on before anything else", async () => {
    const tty = [process.stdin, process.stdout].map((stream) => [stream, stream.isTTY] as const);
    for (const [stream] of tty)
      Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    try {
      link(".omega", "/on-server/x");
      expect(await tryRunFastCommand(["chat", "--workspace", folder])).toBe(false);
      expect(steps).toEqual(["asks for trust in a chat"]);
      steps.length = 0;
      rmSync(path.join(folder, ".omega"));
      expect(await tryRunFastCommand(["chat", "--workspace", folder])).toBe(false);
      expect(steps).toEqual(["asks for trust in a chat", "looks into the folder"]);
      // In a trusted folder nobody is asked, so a link of the person's own does not cost the quick start.
      vi.stubEnv("OMEGA_HOME", path.join(folder, "home"));
      link(".omega", "/on-server/x");
      recordDirectoryTrustDecision({ workspaceRoot: folder, decision: "trusted", sessionId: "s" });
      steps.length = 0;
      expect(await tryRunFastCommand(["chat", "--workspace", folder])).toBe(false);
      expect(steps).toEqual(["asks for trust in a chat", "looks into the folder"]);
    } finally {
      vi.unstubAllEnvs();
      for (const [stream, value] of tty)
        Object.defineProperty(stream, "isTTY", { value, configurable: true });
    }
  });
});

it("every way into a chat begins with it", () => {
  const src = fileURLToPath(new URL("..", import.meta.url));
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (name) => /\.tsx?$/.test(name) && !/\.test(?:-helper)?\.tsx?$/.test(name),
  );
  const ways = files.flatMap((name) => {
    const text = readFileSync(path.join(src, name), "utf8");
    // Who makes the controller of a chat, draws its first screen, or serves chats in a browser.
    const makes = text.search(
      /(?<!function )\b(?:createLiveTuiController|tryRunFastChatTui|createWebChatServer)\(/,
    );
    if (makes < 0) return [];
    const begins = text.search(/(?<!function )\b(?:chatBegins|leavesFolderToTheQuestion)\(/);
    return [{ name: name.replaceAll("\\", "/"), isFirst: begins >= 0 && begins < makes }];
  });
  expect(ways.map(({ name }) => name).sort()).toEqual([
    "chat/tui/entry.tsx",
    "cli-fast-dispatch.ts",
    "gateway/chat-turn.ts",
    "web-command.ts",
  ]);
  expect(ways.filter(({ isFirst }) => !isFirst)).toEqual([]);
});

it.each([
  [
    "chat-command.ts",
    ["chatBegins", "chatMayOpen", "await applyChatWorktreeLaunch", "chatMayOpen"],
  ],
  ["web-command.ts", ["chatBegins", "serverMayOpen", "await createWebChatServer"]],
  ["gateway/gateway-command.ts", ["chatBegins", "serverMayOpen", "resolveProjectId"]],
])("%s asks about the folder before it reads anything there", (name, calls) => {
  const text = readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");
  let at = 0;
  for (const call of calls) {
    const next = text.indexOf(`${call}(`, at);
    expect(next, call).toBeGreaterThan(at);
    at = next + 1;
  }
});
