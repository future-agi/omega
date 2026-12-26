/** A yes "in this chat" to a script of the project and to edits holds when the person opens the same chat again, and nowhere else. */
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eraseChatSessions } from "../chat-session-erasure.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { projectState, UNTIL_CLOSED } from "./kept-families.js";
import type { ChatOperatorState } from "./operator-state.js";
import { ChatSessionStoreV2 } from "./session-store-v2.js";
import {
  afterClearing,
  openKeptAnswers,
  reopenKeptAnswers,
  leaveKeptAnswers,
  SessionToolApprovals,
  type ChatOfAnswers,
} from "./session-tool-approvals.js";
import { endEdits } from "./take-back-yes.js";
import { approvalYesLabel } from "./tui/components/approval-card-text.js";
import type { AllowedFamily } from "./yes-kinds.js";

const PRINT = "a".repeat(64);
const HELD = { trustedFolder: true, fenced: true };
let home = "";
let shop = "";
let env: NodeJS.ProcessEnv = {};
const npmTest = (): AllowedFamily => ({ name: "npm test", place: shop, ranIn: shop, print: PRINT });
const answersIn = (): string[] => {
  const folder = path.join(env["OMEGA_HOME"]!, "chat-answers");
  return existsSync(folder) ? readdirSync(folder) : [];
};

const decide = (workspaceRoot: string, decision: "trusted" | "reduced"): unknown =>
  recordDirectoryTrustDecision({ workspaceRoot, decision, sessionId: "t", env });

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-kept-"));
  shop = path.join(home, "shop");
  mkdirSync(shop);
  env = { HOME: home, OMEGA_HOME: path.join(home, ".omega") };
  decide(shop, "trusted");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const agent = { id: "omega-chat", name: "omega", model: "echo/echo", instructions: "i" };
const newChat = (store: ChatSessionStoreV2, sessionId: string) =>
  store.create({
    agent,
    input: { input: "", sessionId },
    metadata: { chatSessionId: sessionId, transcript: [] },
  });

const storeOf = (folder = shop): ChatSessionStoreV2 =>
  new ChatSessionStoreV2(path.join(folder, ".omega/chat-sessions.json"), {
    notify: () => undefined,
  });

/** A chat with one turn, as a window opens it. */
async function open(sessionId = "one", more: Partial<ChatOfAnswers> = {}, folder = shop) {
  const store = storeOf(folder);
  const found = await store.findBySessionId(sessionId);
  const record = found ?? (await newChat(store, sessionId));
  const answers = new SessionToolApprovals();
  const chat: ChatOfAnswers = {
    store,
    recordId: record.id,
    workspaceRoot: folder,
    env,
    mode: "default",
    ...more,
  };
  const row = openKeptAnswers(answers, chat);
  const turn = (words = "hello"): Promise<unknown> =>
    store.update(record.id, { metadata: { transcript: [{ role: "user", content: words }] } });
  return { store, record, answers, chat, row, turn, close: () => leaveKeptAnswers(answers) };
}
type Window = Awaited<ReturnType<typeof open>>;
const holds = ({ answers }: Pick<Window, "answers">): readonly string[] => [
  ...answers.families(HELD).map(({ name }) => name),
  ...(answers.allowsEditsOf([path.join(shop, "a.ts")], HELD) ? ["edits"] : []),
];

/** The first window: npm test and edits are allowed, a turn is saved, the window is closed. */
async function allowed(): Promise<Window> {
  const first = await open();
  await first.turn();
  first.answers.familiesOnCard([npmTest()], HELD)();
  first.answers.editsOnCard(shop, HELD)();
  await first.turn("run the tests");
  first.close();
  return first;
}

it("holds when the same chat is opened again, and the row says so", async () => {
  await allowed();
  expect(answersIn()).toEqual([expect.stringMatching(/^[0-9a-f]{40}\.json$/u)]);
  const again = await open();
  expect(holds(again)).toEqual(["npm test", "edits"]);
  expect(again.row).toBe(
    "Still allowed in this chat: npm test, changes to files in shop. /approve clear takes it back.",
  );
  expect(answersIn()).toEqual([
    expect.stringMatching(new RegExp(`^[0-9a-f]{40}\\.${process.pid}\\.open$`, "u")),
  ]);
  await again.turn("and once more");
  again.close();
  expect(holds(await open())).toEqual(["npm test", "edits"]);
});

it("keeps no exact line, no file outside, no pages, no call of a tool, no script file, no git commands", async () => {
  const { answers, turn, close } = await open();
  await turn();
  answers.commandOnCard("key", "curl https://example.com", HELD)();
  answers.outside.allowForChat("/etc/hosts");
  answers.pagesOnCard(HELD, true)();
  answers.onCard("key", { toolName: "x" } as never, true)();
  answers.familiesOnCard(
    [
      { ...npmTest(), name: "node tools/x.js" },
      { ...npmTest(), name: "git commands" },
    ],
    HELD,
  )();
  close();
  expect(answersIn()).toEqual([]);
  expect((await open()).answers.allowed).toEqual([]);
});

// Other programs are started and ended here; a busy machine needs more than five seconds for some of it.
vi.setConfig({ testTimeout: 30_000 });

describe("another chat, or a changed one, begins without any", () => {
  it.each<readonly [string, (first: Window) => unknown]>([
    [
      "one letter of the chat is another",
      ({ record }) => {
        const file = path.join(shop, ".omega/chat-sessions.v2/records", `${record.id}.json`);
        writeFileSync(file, readFileSync(file, "utf8").replace("run the tests", "run the pests"));
      },
    ],
    [
      "the folder was made anew at the same place",
      () => {
        renameSync(shop, `${shop}-old`);
        cpSync(`${shop}-old`, shop, { recursive: true });
        rmSync(`${shop}-old`, { recursive: true });
      },
    ],
    [
      "the answers were changed",
      () => {
        const file = path.join(env["OMEGA_HOME"]!, "chat-answers", answersIn()[0]!);
        writeFileSync(file, readFileSync(file, "utf8").replace("npm test", "npm toast"));
      },
    ],
    [
      "the answers have no signature",
      () => {
        const file = path.join(env["OMEGA_HOME"]!, "chat-answers", answersIn()[0]!);
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), mac: "" }));
      },
    ],
    [
      "the answers were cut off",
      () => {
        const file = path.join(env["OMEGA_HOME"]!, "chat-answers", answersIn()[0]!);
        writeFileSync(file, readFileSync(file, "utf8").slice(0, 80));
      },
    ],
    ["the folder is no longer trusted", () => decide(shop, "reduced")],
    [
      "nobody opened it for more than thirty days",
      () => {
        const then = Date.now() / 1000 - 31 * 86_400;
        utimesSync(path.join(env["OMEGA_HOME"]!, "chat-answers", answersIn()[0]!), then, then);
      },
    ],
    [
      "the key of this computer is another",
      () => {
        const key = path.join(env["OMEGA_HOME"]!, "approval-rules.key");
        writeFileSync(key, "0".repeat(64));
      },
    ],
  ])("%s", async (_what, then) => {
    then(await allowed());
    const again = await open();
    expect(holds(again)).toEqual([]);
    expect(again.row).toBeUndefined();
    again.close();
    expect(answersIn()).toEqual([]);
  });

  it("the answers of another chat under the name of this one", async () => {
    await allowed();
    const other = await open("two");
    await other.turn();
    other.close();
    const folder = path.join(env["OMEGA_HOME"]!, "chat-answers");
    const mine = answersIn()[0]!;
    other.answers.familiesOnCard([npmTest()], HELD)();
    const again = await open("two");
    again.answers.familiesOnCard([npmTest()], HELD)();
    again.close();
    const theirs = answersIn().find((file) => file !== mine)!;
    cpSync(path.join(folder, mine), path.join(folder, theirs));
    expect(holds(await open("two"))).toEqual([]);
  });

  it("the same chat in a copy of the folder", async () => {
    await allowed();
    const copy = path.join(home, "copy");
    cpSync(shop, copy, { recursive: true });
    decide(copy, "trusted");
    expect((await open("one", {}, copy)).answers.allowed).toEqual([]);
  });

  it("another chat in the same window, and the first one when it comes back", async () => {
    const first = await open();
    await first.turn();
    first.answers.familiesOnCard([npmTest()], HELD)();
    await first.turn();
    const second = await newChat(first.store, "two");
    expect(
      reopenKeptAnswers(first.answers, { ...first.chat, recordId: second.id }),
    ).toBeUndefined();
    expect(holds(first)).toEqual([]);
    await first.store.findBySessionId("one");
    expect(reopenKeptAnswers(first.answers, first.chat)).toContain("npm test");
    expect(holds(first)).toEqual(["npm test"]);
  });
});

describe("a chat that this window left, and writes once more", () => {
  const leave = async (): Promise<Window> => {
    const first = await open();
    await first.turn();
    first.answers.familiesOnCard([npmTest()], HELD)();
    await first.turn("run the tests");
    reopenKeptAnswers(first.answers, {
      ...first.chat,
      recordId: (await newChat(first.store, "two")).id,
    });
    return first;
  };
  const atTheEnd = ({ store, record }: Window): Promise<unknown> =>
    store.update(record.id, { metadata: { backgroundTasks: [] } });

  it("keeps its answers", async () => {
    const first = await leave();
    await atTheEnd(first);
    await atTheEnd(first);
    expect(holds(first)).toEqual([]);
    expect(holds(await open())).toEqual(["npm test"]);
  });

  it("but not when something else changed it in between", async () => {
    const first = await leave();
    const file = path.join(shop, ".omega/chat-sessions.v2/records", `${first.record.id}.json`);
    writeFileSync(file, readFileSync(file, "utf8").replace("run the tests", "run the pests"));
    await atTheEnd(first);
    await atTheEnd(first);
    expect(holds(await open())).toEqual([]);
  });

  it("and not when they were taken back in another window", async () => {
    const first = await leave();
    rmSync(path.join(env["OMEGA_HOME"]!, "chat-answers"), { recursive: true });
    await atTheEnd(first);
    expect(answersIn()).toEqual([]);
  });
});

describe("taken back", () => {
  it("is gone for the next window too, in the same moment", async () => {
    await allowed();
    const again = await open();
    again.answers.endCommands(
      (name) => name === "npm test",
      () => false,
    );
    expect(
      readFileSync(path.join(env["OMEGA_HOME"]!, "chat-answers", answersIn()[0]!), "utf8"),
    ).not.toContain("npm test");
    again.answers.clearEdits();
    expect(answersIn()).toEqual([]);
    expect(again.answers.isUnwritten).toBe(false);
    again.close();
    expect(holds(await open())).toEqual([]);
  });

  it.each<readonly [string, (answers: SessionToolApprovals) => unknown, readonly string[]]>([
    [
      "a script",
      (answers) =>
        answers.endCommands(
          (name) => name === "npm test",
          () => false,
        ),
      ["edits"],
    ],
    ["edits", (answers) => answers.clearEdits(), ["npm test"]],
    ["everything", (answers) => answers.clear(), []],
  ])(
    "before the first turn of another program, which then is killed: %s",
    async (_what, takeBack, left) => {
      await allowed();
      const anew = async () => {
        vi.resetModules();
        const { ChatSessionStoreV2: Store } = await import("./session-store-v2.js");
        const own = await import("./session-tool-approvals.js");
        const store = new Store(path.join(shop, ".omega/chat-sessions.json"), {
          notify: () => undefined,
        });
        const record = (await store.findBySessionId("one"))!;
        const answers = new own.SessionToolApprovals();
        own.openKeptAnswers(answers, {
          store,
          recordId: record.id,
          workspaceRoot: shop,
          env,
          mode: "default",
        });
        return { answers };
      };
      const second = await anew();
      expect(holds(second)).toEqual(["npm test", "edits"]);
      takeBack(second.answers);
      expect(holds(await anew())).toEqual(left);
    },
  );

  it("a no after the yes ends it with the window", async () => {
    await allowed();
    const again = await open();
    again.answers.noteNo([`runs npm test in ${shop}`], "npm test");
    again.close();
    expect(holds(await open())).toEqual(["edits"]);
  });

  it("in a second window: the first one has the answers, and the file of both is gone", async () => {
    await allowed();
    const first = await open();
    const folder = path.join(env["OMEGA_HOME"]!, "chat-answers");
    // The first window is another program: its number is the one of the program that runs these tests.
    const other = path.join(
      folder,
      answersIn()[0]!.replace(`.${process.pid}.`, `.${process.ppid}.`),
    );
    renameSync(path.join(folder, answersIn()[0]!), other);
    const second = await open();
    expect(holds(second)).toEqual([]);
    second.answers.clear();
    expect(afterClearing(second.answers)).toContain("another window");
    expect(existsSync(other)).toBe(false);
    // The first window sees at its next change that the file is gone, and writes none again.
    first.answers.editsOnCard(shop, HELD)();
    first.close();
    second.close();
    expect(holds(await open())).toEqual([]);
  });

  it("everything, in a window that has none of it: while only plans are made", async () => {
    await allowed();
    const plan = await open("one", { mode: "plan" });
    plan.answers.clear();
    expect(afterClearing(plan.answers)).toBeUndefined();
    expect(answersIn()).toEqual([]);
  });

  it("says so when the file cannot be written", async () => {
    await allowed();
    const again = await open();
    const folder = path.join(env["OMEGA_HOME"]!, "chat-answers");
    mkdirSync(path.join(folder, `${answersIn()[0]!}.new`));
    const state = {
      approvedCommandPrefixes: [],
      approvedToolCalls: again.answers,
    } as unknown as ChatOperatorState;
    expect(endEdits(state).join("\n")).toContain(
      "when you open this chat again, it can hold again",
    );
  });
});

describe("where nothing holds the commands", () => {
  const OPEN = { trustedFolder: true, fenced: false };
  const ONE = "1".repeat(40);
  const TWO = "2".repeat(40);
  const put = (name: string, text: string, folder = shop): void => {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), text);
  };
  const repository = (): void => {
    put(".git/HEAD", "ref: refs/heads/main\n");
    put(".git/refs/heads/main", `${ONE}\n`);
    put("package-lock.json", "{}");
  };
  const allowedOpenly = async (standing = OPEN, family = npmTest()): Promise<Window> => {
    const first = await open();
    await first.turn();
    first.answers.familiesOnCard([family], standing)();
    await first.turn("run the tests");
    return first;
  };
  const isAllowed = async (now = OPEN): Promise<boolean> => {
    const { answers, row, close } = await open();
    const { length } = answers.families(now);
    expect(row).toBe(
      length === 0
        ? undefined
        : "Still allowed in this chat: npm test. /approve clear takes it back.",
    );
    close();
    return length > 0;
  };

  it("holds while the commit and the packages are the same", async () => {
    repository();
    (await allowedOpenly()).close();
    put("src/shop.ts", "changed by hand");
    expect(await isAllowed()).toBe(true);
    expect(await isAllowed()).toBe(true);
  });

  it.each<readonly [string, () => void]>([
    ["another commit", () => put(".git/refs/heads/main", TWO)],
    [
      "another branch with another commit",
      () => (put(".git/refs/heads/next", TWO), put(".git/HEAD", "ref: refs/heads/next\n")),
    ],
    ["another lock file", () => put("package-lock.json", '{"a":1}')],
    ["one more lock file", () => put("yarn.lock", "")],
    [
      "an installation that left the lock file alone",
      () => put("node_modules/.package-lock.json", "{}"),
    ],
    ["no lock file", () => rmSync(path.join(shop, "package-lock.json"))],
    ["a commit that cannot be read", () => put(".git/HEAD", "ref: refs/heads/.invalid\n")],
    ["no git", () => rmSync(path.join(shop, ".git"), { recursive: true })],
  ])("ends with %s", async (_what, then) => {
    repository();
    (await allowedOpenly()).close();
    then();
    expect(await isAllowed()).toBe(false);
    expect(answersIn()).toEqual([]);
  });

  it("holds after a commit that was made while the window was open", async () => {
    repository();
    const first = await allowedOpenly();
    put(".git/refs/heads/main", TWO);
    first.close();
    expect(await isAllowed()).toBe(true);
  });

  it("is not kept without git, in a folder that is not trusted, and for a script file", async () => {
    (await allowedOpenly()).close();
    expect(answersIn()).toEqual([]);
    repository();
    (await allowedOpenly({ trustedFolder: false, fenced: false })).close();
    (await allowedOpenly(OPEN, { ...npmTest(), name: "node tools/x.js" })).close();
    expect(answersIn()).toEqual([]);
  });

  it("a yes from behind a fence does not cover it", async () => {
    repository();
    (await allowedOpenly(HELD)).close();
    const again = await open();
    expect(again.answers.families(OPEN)).toEqual([]);
    expect(again.answers.families(HELD)).toHaveLength(1);
  });

  it("the state is the one of the commit, wherever git writes it", () => {
    repository();
    const loose = projectState(shop);
    expect(loose).toMatch(/^[0-9a-f]{64}$/u);
    rmSync(path.join(shop, ".git/refs/heads/main"));
    expect(projectState(shop)).toBeUndefined();
    put(
      ".git/packed-refs",
      `# pack-refs with: peeled\n${TWO} refs/heads/not/refs/heads/main\n${ONE} refs/heads/main\n`,
    );
    expect(projectState(shop)).toBe(loose);
    put(".git/HEAD", `${ONE}\n`);
    expect(projectState(shop)).toBe(loose);
    put(".git/HEAD", "ref: refs/../HEAD\n");
    expect(projectState(shop)).toBeUndefined();
  });

  it("a folder of the project has the packages above it too, and a worktree its own commit", () => {
    repository();
    put("api/package.json", "{}");
    const before = projectState(path.join(shop, "api"));
    put("package-lock.json", '{"a":1}');
    expect(projectState(path.join(shop, "api"))).not.toBe(before);
    const tree = path.join(home, "tree");
    put(".git/worktrees/tree/HEAD", "ref: refs/heads/next\n");
    put(".git/worktrees/tree/commondir", "../..\n");
    put(".git", `gitdir: ${path.join(shop, ".git/worktrees/tree")}\n`, tree);
    expect(projectState(tree)).toBeUndefined();
    put(".git/refs/heads/next", TWO);
    const one = projectState(tree);
    expect(one).toMatch(/^[0-9a-f]{64}$/u);
    put(".git/refs/heads/main", TWO);
    expect(projectState(tree)).toBe(one);
    put(".git/refs/heads/next", ONE);
    expect(projectState(tree)).not.toBe(one);
  });
});

describe("a deleted chat takes its answers along", () => {
  it("when `omega memory erase --transcripts` erases it, closed or open", async () => {
    vi.stubEnv("OMEGA_HOME", env["OMEGA_HOME"]);
    const erase = async ({ store, record }: Window): Promise<void> => {
      mkdirSync(path.join(home, "receipts"), { recursive: true });
      await eraseChatSessions(
        path.join(shop, ".omega/chat-sessions.json"),
        [(await store.get(record.id))!],
        path.join(home, "receipts"),
        { reason: "t", requestedBy: "t" },
      );
    };
    const other = await open("two");
    await other.turn();
    other.answers.editsOnCard(shop, HELD)();
    other.close();
    await erase(await allowed());
    expect(answersIn()).toHaveLength(1);
    await allowed();
    const again = await open();
    await erase(again);
    again.answers.editsOnCard(shop, HELD)();
    again.close();
    expect(answersIn()).toHaveLength(1);
    expect((await open("two")).row).toContain("changes to files in shop");
  });

  it("and those of chats that nobody opens any more go when another one is opened", async () => {
    await allowed();
    const then = Date.now() / 1000 - 31 * 86_400;
    utimesSync(path.join(env["OMEGA_HOME"]!, "chat-answers", answersIn()[0]!), then, then);
    await open("two");
    expect(answersIn()).toEqual([]);
  });
});

it("a window that was killed keeps nothing from the next one", async () => {
  await allowed();
  const folder = path.join(env["OMEGA_HOME"]!, "chat-answers");
  const file = answersIn()[0]!;
  renameSync(path.join(folder, file), path.join(folder, file.replace(".json", ".2147483600.open")));
  expect(holds(await open())).toEqual(["npm test", "edits"]);
});

it("nothing is taken along while only plans are made, and it stays for later", async () => {
  await allowed();
  const plan = await open("one", { mode: "plan" });
  expect(holds(plan)).toEqual([]);
  await plan.turn("make a plan");
  await plan.turn("make a better plan");
  plan.close();
  expect(holds(await open())).toEqual(["npm test", "edits"]);
});

it("a window that began with a plan keeps its own answers, and a no there ends the ones before", async () => {
  await allowed();
  const plan = await open("one", { mode: "plan" });
  plan.answers.editsOnCard(shop, HELD)();
  await plan.turn("do it");
  plan.close();
  const next = await open();
  expect(holds(next)).toEqual(["edits"]);
  next.close();
  const other = await open("one", { mode: "plan" });
  other.answers.noteNo(["runs npm test"], "npm test");
  other.close();
  expect(answersIn()).toEqual([]);
});

it("a yes whose turn never reached the file of the chat is asked about again", async () => {
  const first = await open();
  await first.turn();
  first.answers.familiesOnCard([npmTest()], HELD)();
  first.close();
  appendFileSync(
    path.join(shop, ".omega/chat-sessions.v2/records", `${first.record.id}.json`),
    " ",
  );
  expect(holds(await open())).toEqual([]);
});

it("a choice says how long it holds, also in its short form", () => {
  const line = {
    brief: "exactly this command",
    again: `don't ask again for exactly this command ${UNTIL_CLOSED}`,
  };
  expect(approvalYesLabel("session", line, "brief")).toBe(
    "until you close Omega: exactly this command",
  );
  const script = { brief: "npm test", again: 'don\'t ask again for "npm test" in this chat' };
  expect(approvalYesLabel("session", script, "brief")).toBe("in this chat: npm test");
  expect(approvalYesLabel("session", {}, "brief")).toBe("until you close Omega: the same");
});

it("a chat without such a yes touches nothing in Omega's own folder", async () => {
  // The home this test process began with: a write there is refused, and ends the test.
  const { answers, turn, close } = await open("one", { env: process.env });
  await turn();
  answers.commandOnCard("key", "curl https://example.com", HELD)();
  answers.noteNo(["runs npm test"], "npm test");
  answers.clearEdits();
  await turn("and once more");
  close();
  expect(answers.isUnwritten).toBe(false);
});
