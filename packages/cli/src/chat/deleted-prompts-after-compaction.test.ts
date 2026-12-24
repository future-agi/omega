/**
 * Deleting a chat session takes everything typed in it out of the prompt history, also what a compaction replaced with a summary.
 * A real controller with its own store files, folded by `/compact` or by the automatic fold, then deleted in each of the four ways.
 * A scripted model, no network, synthetic text.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionsCommand } from "../sessions-command.js";
import { deletionLeftovers } from "./deletion-leftovers.js";
import { currentLiveChatSessionRef } from "./session-switch.js";
import { fileComposerDraftStore, tuiComposerDraftFilePath } from "./tui/composer-draft-store.js";
import { fileTuiInputHistoryStore, tuiInputHistoryFilePath } from "./tui/input-history-store.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import {
  ContextPressureProvider,
  HIGH_PRESSURE_PROMPT_TOKENS,
  collector,
  createGitTestWorkspace,
  registerSettleCleanup,
  runSettleCleanups,
  settleTurn,
  systemText,
} from "./tui/settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

const TYPED = [
  "ONEMARK amber archive notes. ".repeat(64).trim(),
  "TWOMARK second question",
  "THREEMARK third question",
  "FOURMARK fourth question",
  "FIVEMARK fifth question",
];
const OTHER = "OTHERMARK typed in another session";

/** A chat with {@link TYPED} in it, folded so that its record no longer holds the first of them. */
async function foldedChat(fold: "/compact" | "the automatic fold") {
  const workspace = await createGitTestWorkspace("omega-delete-folded-");
  const home = await mkdtemp(path.join(tmpdir(), "omega-delete-folded-home-"));
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_BRAIN_DIR: path.join(home, "brain"),
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_NO_SLEEP_INHIBITOR: "1",
    OMEGA_TELEMETRY: "0",
  };
  mkdirSync(env.OMEGA_HOME!);
  for (const key of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR", "OMEGA_TELEMETRY"])
    vi.stubEnv(key, env[key]);
  for (const key of ["OMEGA_TUI_AUTO_COMPACT", "OMEGA_CHAT_STATE_DIR"]) vi.stubEnv(key, undefined);
  const provider = new ContextPressureProvider();
  const controller = createLiveTuiController({
    io: { provider, workspace, env },
    args: [
      "--model",
      "gemini-3.5-flash",
      "--no-society-auto",
      "--max-retries",
      "0",
      ...(fold === "/compact" ? ["--no-auto-compact"] : []),
    ],
    workspaceRoot: workspace,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
  };
  registerSettleCleanup(async () => {
    await stop();
    for (const folder of [workspace, home])
      await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  const c = collector();
  await controller.start(c.handlers);
  controller.setWorkflowMode?.("direct");
  const slash = async (line: string, answer: RegExp) => {
    controller.dispatchSlash!(line);
    await vi.waitFor(() => expect(systemText(c.messages)).toMatch(answer), { timeout: 30_000 });
  };
  const history = fileTuiInputHistoryStore(tuiInputHistoryFilePath(env));
  history.append(OTHER, "chat-other");
  const { sessionId, recordId } = currentLiveChatSessionRef()!;
  for (const [index, line] of TYPED.entries()) {
    history.append(line, recordId); // as the composer does on Enter (App.composer-flows.test.tsx)
    if (fold !== "/compact" && index === TYPED.length - 1)
      provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    await settleTurn(controller, c, line);
  }
  if (fold === "/compact") await slash("/compact", /folded \d+ earlier turns?/u);
  provider.promptTokens = 100;
  expect(systemText(c.messages)).toMatch(/folded \d+ earlier turns?/u);
  const records = path.join(workspace, ".omega", "chat-sessions.v2", "records");
  await vi.waitFor(
    () => {
      const saved = readdirSync(records)
        .map((name) => readFileSync(path.join(records, name), "utf8"))
        .join("\n");
      expect(saved, "the record no longer holds the first prompt").not.toContain("ONEMARK amber");
      expect(saved).toContain("FIVEMARK");
    },
    { timeout: 10_000 },
  );
  const historyFile = tuiInputHistoryFilePath(env);
  return {
    workspace,
    env,
    controller,
    stop,
    slash,
    sessionId,
    recordId,
    records,
    historyFile,
    prompts: () => readFileSync(historyFile, "utf8"),
    said: () => systemText(c.messages),
  };
}
type Chat = Awaited<ReturnType<typeof foldedChat>>;

async function sessionsRm(
  chat: Chat,
  ...flags: string[]
): Promise<{ readonly code: number; readonly out: string }> {
  await chat.stop();
  let out = "";
  const write = (text: string) => {
    out += text;
    return true;
  };
  const code = await sessionsCommand(
    ["rm", chat.sessionId, "--confirm", "--workspace", chat.workspace, ...flags],
    { stdout: { write }, stderr: { write }, env: chat.env, workspace: chat.workspace },
  );
  return { code, out };
}

const WAYS: readonly (readonly [string, (chat: Chat) => Promise<void>])[] = [
  ["/delete confirm", (chat) => chat.slash("/delete confirm", /Deleted session/u)],
  ["/delete --all confirm", (chat) => chat.slash("/delete --all confirm", /1\/1 session cleared/u)],
  [
    "the session picker",
    async (chat) => {
      await chat.slash("/new", /new/iu);
      await vi.waitFor(
        () => expect(currentLiveChatSessionRef()?.sessionId).not.toBe(chat.sessionId),
        { timeout: 10_000 },
      );
      expect(await chat.controller.deleteSession!(chat.sessionId)).toEqual({
        ok: true,
        sessionId: chat.sessionId,
        // What it does not remove is named.
        stillThere: [
          expect.stringContaining("trajectories.jsonl"),
          expect.stringContaining("project memory"),
        ],
      });
    },
  ],
  [
    "omega sessions rm",
    async (chat) => {
      expect(await sessionsRm(chat)).toMatchObject({
        code: 0,
        out: expect.stringContaining("1/1 verified"),
      });
    },
  ],
];

describe.each(["/compact", "the automatic fold"] as const)(
  "after %s, a deleted session leaves nothing typed in it in the prompt history",
  (fold) => {
    it.each(WAYS)(
      "%s",
      async (_name, remove) => {
        const chat = await foldedChat(fold);
        expect(chat.prompts()).toContain("ONEMARK amber");
        const drafts = fileComposerDraftStore(chat.env);
        drafts.save(chat.recordId, { text: "UNSENTMARK a draft", pastes: [] });
        drafts.save("chat-other", { text: "a draft of another session", pastes: [] });
        await remove(chat);
        expect(
          existsSync(tuiComposerDraftFilePath(chat.recordId, chat.env)),
          "the unsent draft goes with the session",
        ).toBe(false);
        expect(drafts.load("chat-other")?.text).toBe("a draft of another session");
        expect(chat.prompts()).not.toMatch(/(?:ONE|TWO|THREE|FOUR|FIVE)MARK/u);
        expect(chat.prompts()).toContain(OTHER);
        expect(chat.said()).not.toMatch(/names? no session/u);
      },
      120_000,
    );
  },
);

it.each(WAYS)(
  "%s keeps the prompts and the draft of a session of the same name that another person or folder has",
  async (_name, remove) => {
    const chat = await foldedChat("/compact");
    const history = fileTuiInputHistoryStore(chat.historyFile);
    history.append("a plan of the other session", "record-other");
    history.append(TYPED[0]!, "record-other");
    const drafts = fileComposerDraftStore(chat.env);
    drafts.save("record-other", { text: "the draft of the other session", pastes: [] });
    drafts.save(chat.recordId, { text: "UNSENTMARK a draft", pastes: [] });
    await remove(chat);
    expect(chat.prompts()).toContain("a plan of the other session");
    expect(chat.prompts().split(JSON.stringify(TYPED[0]!))).toHaveLength(2);
    expect(drafts.load("record-other")?.text).toBe("the draft of the other session");
    expect(existsSync(tuiComposerDraftFilePath(chat.recordId, chat.env))).toBe(false);
  },
  120_000,
);

it("an unsent message kept under the name of a session alone is named, not deleted", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "omega-early-draft-"));
  registerSettleCleanup(async () => rm(home, { recursive: true, force: true }));
  const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
  fileComposerDraftStore(env).save("work", {
    text: "typed before the session was open",
    pastes: [],
  });
  expect(deletionLeftovers({ workspaceRoot: home, env, sessionNames: ["work", "other"] })).toEqual([
    expect.stringContaining(tuiComposerDraftFilePath("work", env)),
  ]);
});

describe("prompts that name no session, saved by an earlier version, are counted and not passed over", () => {
  const forgetSessions = (chat: Chat) =>
    writeFileSync(chat.historyFile, chat.prompts().replace(/,"session":"[^"]*"/gu, ""));

  it("/delete --all confirm", async () => {
    const chat = await foldedChat("/compact");
    forgetSessions(chat);
    await chat.slash("/delete --all confirm --json", /"sessionsCleared":1/u);
    expect(chat.said()).toMatch(/"ok":false/u);
    expect(chat.said()).toMatch(/"promptsUnattributed":\d/u);
  }, 120_000);

  it("omega sessions rm", async () => {
    const chat = await foldedChat("/compact");
    forgetSessions(chat);
    const { code, out } = await sessionsRm(chat);
    expect(out).toMatch(
      /\d prompts in the prompt history name no session, or another one, and may be from what was deleted/u,
    );
    expect(code).toBe(1);
  }, 120_000);
});

it.runIf(process.getuid?.() !== 0)(
  "omega sessions rm names the saved sessions it could not read when it finds none",
  async () => {
    const chat = await foldedChat("/compact");
    await chat.stop();
    const [name] = readdirSync(chat.records) as [string];
    chmodSync(path.join(chat.records, name), 0o000);
    try {
      const { code, out } = await sessionsRm(chat);
      expect(code).toBe(1);
      expect(out).toContain(
        `was not found, but these saved session files could not be read: ${name}. Nothing was erased.`,
      );
    } finally {
      chmodSync(path.join(chat.records, name), 0o600);
    }
  },
  120_000,
);
