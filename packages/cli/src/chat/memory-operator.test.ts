import { InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FORGET_MAX_MATCHES,
  MEMORY_USER_FACT_TAG,
  TUI_MEMORY_JSON_UNSUPPORTED,
  findAutoSupersededFactIds,
  findForgetTargets,
  forgetUserFactsReport,
  forgetVerifiedUserFacts,
  formatTuiMemoryBoard,
  formatTuiMemorySearch,
  listProjectMemoryRecords,
  rememberVerifiedUserFact,
  scrubForgottenFactsFromSessionStore,
  searchProjectMemoryRecords,
  userFactContents
} from "./memory-operator.js";

const SCOPE = { projectId: "proj-a", sessionId: "sess-1", agentId: "omega-chat" };

async function seedStore() {
  const store = new InMemoryMemoryStore();
  await store.put({
    scope: "workspace",
    workspaceId: SCOPE.projectId,
    agentId: SCOPE.agentId,
    content: "I prefer ISO dates",
    tags: [MEMORY_USER_FACT_TAG],
    importance: 0.9
  });
  await store.put({
    scope: "workspace",
    workspaceId: SCOPE.projectId,
    agentId: SCOPE.agentId,
    content: "always use pnpm",
    tags: ["convention"],
    importance: 0.5
  });
  await store.put({
    scope: "session",
    sessionId: SCOPE.sessionId,
    agentId: SCOPE.agentId,
    content: "this session noted the payment bug",
    tags: ["session-note"],
    importance: 0.3
  });
  await store.put({
    scope: "workspace",
    workspaceId: "other-proj",
    agentId: SCOPE.agentId,
    content: "someone else's fact",
    tags: [MEMORY_USER_FACT_TAG],
    importance: 0.9
  });
  return store;
}

describe("memory-operator (shared TUI + line-mode contract)", () => {
  it("lists the full project table — conventions and session notes are not hidden behind user-facts", async () => {
    const store = await seedStore();
    const records = await listProjectMemoryRecords(store, SCOPE);
    expect(records.map((r) => r.content).sort()).toEqual([
      "I prefer ISO dates",
      "always use pnpm",
      "this session noted the payment bug"
    ].sort());
    expect(userFactContents(records)).toEqual(["I prefer ISO dates"]);
  });

  it("TUI board shows conventions so facts do not look vanished", async () => {
    const store = await seedStore();
    const board = formatTuiMemoryBoard(await listProjectMemoryRecords(store, SCOPE));
    expect(board).toContain("project memory (3)");
    expect(board).toContain("I prefer ISO dates");
    expect(board).toContain("convention — always use pnpm");
    expect(board).toContain("this session noted the payment bug");
    expect(board).not.toMatch(/Nothing saved yet/i);
  });

  it("empty user-facts still lists other project records instead of claiming nothing is saved", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: SCOPE.projectId,
      agentId: SCOPE.agentId,
      content: "always use pnpm",
      tags: ["convention"],
      importance: 0.5
    });
    const board = formatTuiMemoryBoard(await listProjectMemoryRecords(store, SCOPE));
    expect(board).toContain("saved facts: none yet");
    expect(board).toContain("always use pnpm");
    expect(board).not.toMatch(/Nothing saved yet/i);
  });

  it("/recall <query> searches the same project table both surfaces use", async () => {
    const store = await seedStore();
    const hits = await searchProjectMemoryRecords(store, "pnpm", SCOPE);
    expect(hits.map((r) => r.content)).toEqual(["always use pnpm"]);
    const copy = formatTuiMemorySearch("pnpm", hits);
    expect(copy).toContain("always use pnpm");
    expect(copy).toContain("/memory lists the full project table");
  });

  it("search-blind stores still match by substring so /recall cannot silently no-op", async () => {
    const inner = await seedStore();
    const store = {
      put: inner.put.bind(inner),
      list: inner.list.bind(inner),
      delete: inner.delete.bind(inner),
      search: async () => []
    } as unknown as InMemoryMemoryStore;
    const hits = await searchProjectMemoryRecords(store, "payment", SCOPE);
    expect(hits.map((r) => r.content)).toEqual(["this session noted the payment bug"]);
  });

  it("remember + forget share one user-fact tag and a list-scan fallback", async () => {
    const store = new InMemoryMemoryStore();
    const remembered = await rememberVerifiedUserFact(store, "I prefer ISO dates", SCOPE, "test");
    expect(remembered.ok).toBe(true);
    const listed = await listProjectMemoryRecords(store, SCOPE);
    expect(listed[0]?.tags).toContain(MEMORY_USER_FACT_TAG);
    const blind = {
      put: store.put.bind(store),
      list: store.list.bind(store),
      delete: store.delete.bind(store),
      search: async () => []
    } as unknown as InMemoryMemoryStore;
    const targets = await findForgetTargets(blind, "ISO", SCOPE);
    expect(targets).toHaveLength(1);
    expect(FORGET_MAX_MATCHES).toBe(5);
  });

  it("TUI --json is documented as unsupported, not faked", () => {
    const board = formatTuiMemoryBoard([], { jsonRequested: true });
    expect(board).toContain(TUI_MEMORY_JSON_UNSUPPORTED);
  });
});

class DeleteThrowsStore extends InMemoryMemoryStore {
  override async delete(): Promise<boolean> {
    throw new Error("disk full: delete refused");
  }
}

describe("F6: /forget reports a delete that failed", () => {
  it("lists the fact as failed (and still stored) when the store's delete throws", async () => {
    const store = new DeleteThrowsStore();
    await store.put({ scope: "workspace", workspaceId: SCOPE.projectId, agentId: SCOPE.agentId, content: "my passport is X123", tags: [MEMORY_USER_FACT_TAG], importance: 0.9 });
    const report = await forgetUserFactsReport(store, "passport", SCOPE);
    expect(report.erased).toEqual([]);
    expect(report.failed).toEqual([expect.objectContaining({ content: "my passport is X123", reason: expect.stringContaining("disk full") })]);
    expect((await store.list("workspace")).map((r) => r.content)).toContain("my passport is X123");
    expect(await forgetVerifiedUserFacts(store, "passport", SCOPE)).toEqual([]);
  });

  it("a store that answers false is a failure, a working store erases and reports no failure", async () => {
    const refusing = new InMemoryMemoryStore();
    refusing.delete = async () => false;
    await refusing.put({ scope: "workspace", workspaceId: SCOPE.projectId, agentId: SCOPE.agentId, content: "ssn 000", tags: [MEMORY_USER_FACT_TAG], importance: 0.9 });
    const refused = await forgetUserFactsReport(refusing, "ssn", SCOPE);
    expect(refused.failed).toHaveLength(1);
    const ok = await seedStore();
    const done = await forgetUserFactsReport(ok, "ISO dates", SCOPE);
    expect(done.failed).toEqual([]);
    expect(done.erased).toHaveLength(1);
    expect((await ok.list("workspace")).some((r) => r.content.includes("ISO dates"))).toBe(false);
  }, 20_000); // a refusing store makes verifiablyDeleteMemory re-read 5 times, 1.5 s apart
});

describe("BUG-012: /memory truncates long raw markdown entries cleanly", () => {
  it("caps project entries with a clean ellipsis instead of dumping walls of raw markdown", async () => {
    const store = new InMemoryMemoryStore();
    const huge = `User: What are all your capabilities? Assistant: ${"## Section with markdown details and bullet lists ".repeat(20)}`;
    await store.put({
      scope: "workspace",
      workspaceId: SCOPE.projectId,
      agentId: SCOPE.agentId,
      content: huge,
      tags: ["turn"],
      importance: 0.5
    });
    const records = await listProjectMemoryRecords(store, SCOPE);
    const lines = formatTuiMemoryBoard(records).split("\n");
    const entryLine = lines.find((line) => line.includes("User: What are all your capabilities?"));
    expect(entryLine).toBeDefined();
    expect(entryLine!.length).toBeLessThan(180);
    expect(entryLine!).toContain("…");
  });
});

describe("the words of /recall and /forget in every script", () => {
  it.each([
    ["用户的猫叫小白。", "用户的狗叫大黑。", "小白 猫"],
    ["उपयोगकर्ता की बिल्ली का नाम मोती है।", "उपयोगकर्ता के कुत्ते का नाम शेरू है।", "मोती बिल्ली"],
    ["قطة المستخدم اسمها لولو.", "كلب المستخدم اسمه ركس.", "لولو قطة"],
    ["Die Katze heißt Möhre.", "Der Hund heißt Bär.", "Möhre Katze"]
  ])("finds %s and not the other one by its words in another order", async (wanted, other, query) => {
    const store = new InMemoryMemoryStore();
    for (const fact of [wanted, other]) await rememberVerifiedUserFact(store, fact, SCOPE, "test");
    expect((await findForgetTargets(store, query, SCOPE)).map((record) => record.content)).toEqual([wanted]);
  });
});

describe("/forget erases only what holds every word of the request", () => {
  const erasedBy = async (query: string, facts: readonly string[]) => {
    const store = new InMemoryMemoryStore();
    for (const fact of facts) await rememberVerifiedUserFact(store, fact, SCOPE, "test");
    const { erased } = await forgetUserFactsReport(store, query, SCOPE);
    return { erased: erased.map((item) => item.content).sort(), shown: (await searchProjectMemoryRecords(store, query, SCOPE)).map((record) => record.content) };
  };

  it.each([
    ["Hindi", "मेरी गाय का नाम", ["मेरी गाय का नाम गौरी है।"], ["मेरी माँ का नाम सीता है।", "मेरी नाव का नाम लहर है।", "मेरी साइकिल का रंग नीला है।"]],
    ["Hindi, in another order", "गौरी गाय नाम", ["मेरी गाय का नाम गौरी है।"], ["मेरी माँ का नाम सीता है।", "नाम वाली गायें गौरीपुर में हैं।"]],
    ["Arabic", "سيارة المستخدم اسمها", ["سيارة المستخدم اسمها نجمة."], ["حصان المستخدم اسمه برق.", "دراجة المستخدم اسمها ريح."]],
    ["German", "Schlüssel für Büro", ["Der Schlüssel für das Büro liegt im Flur."], ["Der Schlüssel für den Keller liegt im Flur.", "Der Kaffee für das Büro kommt am Montag."]],
    ["French", "le café à Lyon", ["Le café préféré est à Lyon."], ["Le thé préféré est à Lyon.", "Le café du matin est à Nantes."]],
    ["Chinese, a one-character word", "小白 狗", [], ["用户的猫叫小白。", "用户的狗叫大黑。"]],
    ["Chinese, a date inside another date", "1月8日 会议", ["1月8日在南京有会议。"], ["11月8日的会议在南京。", "1月8日去北京。"]],
    ["Chinese and Latin letters in one run", "iphone 密码", ["我的iPhone密码是蓝色的。"], ["我的iPhone在桌上。"]],
    ["English", "ferry ticket drawer", ["The ferry ticket is in the drawer."], ["The ferry leaves from Oslo at nine.", "The spare key is in the drawer."]],
    ["English, without its small words", "the label of the apple box", ["Every apple box has a green label."], ["Every pear box has a blue label.", "The apple cake is in a box."]],
    ["English, whose it is", "the name of my boat", ["The name of my boat is Swift."], ["The name of Omar's boat is Heron."]],
    ["Italian, a small word that says where to", "treno a Roma", [], ["Il treno da Roma parte alle nove."]],
    ["English, one letter", "plan B budget", [], ["Plan A budget is 40000 euros.", "Plan C budget is 90000 euros."]],
    ["English, a word inside another word", "cat name", ["The name of the cat is Luna."], ["The category name is tools."]]
  ])("%s", async (_name, query, meant, others) => {
    const found = await erasedBy(query, [...others, ...meant]);
    expect(found.erased).toEqual([...meant].sort());
  });

  it("keeps the wider match for /recall", async () => {
    const { erased, shown } = await erasedBy("ferry ticket drawer", ["The ferry ticket was cheap."]);
    expect(erased).toEqual([]);
    expect(shown).toEqual(["The ferry ticket was cheap."]);
  });

  it("does not erase a lesson because it shares a number and the small words of a Hindi request", async () => {
    const store = new InMemoryMemoryStore();
    await rememberVerifiedUserFact(store, "मेरी गाय का नाम गौरी 2019 है।", SCOPE, "test");
    const lesson = await store.put({ scope: "workspace", workspaceId: SCOPE.projectId, agentId: SCOPE.agentId, content: "मेरी रिपोर्ट का नाम सूची 2019 है।", tags: ["lesson"], importance: 0.5 });
    const { erased } = await forgetUserFactsReport(store, "मेरी गाय का नाम", SCOPE);
    expect(erased).toHaveLength(1);
    expect(await store.get(lesson.id)).toBeDefined();
  });
});

describe("automatic superseding and session-transcript erasure scrubbing", () => {
  it("rememberVerifiedUserFact auto-supersedes stale v1 fact without explicit replaces", async () => {
    const store = new InMemoryMemoryStore();
    const v1 = await rememberVerifiedUserFact(store, "Primary database is Postgres.", SCOPE, "slash");
    expect(v1.ok).toBe(true);
    const v2 = await rememberVerifiedUserFact(
      store,
      "We migrated primary database from Postgres to ClickHouse.",
      SCOPE,
      "slash",
    );
    expect(v2.ok).toBe(true);
    const v2Rec = await store.get(v2.id!);
    expect((v2Rec?.metadata as Record<string, unknown>)?.supersedes).toContain(v1.id);
    const hits = await searchProjectMemoryRecords(store, "What is our primary database?", SCOPE);
    expect(hits.map((h) => h.content)).toEqual([
      "We migrated primary database from Postgres to ClickHouse.",
    ]);
  });

  it("findAutoSupersededFactIds detects subject updates and ignores unrelated facts", async () => {
    const store = new InMemoryMemoryStore();
    const r1 = await store.put({
      scope: "workspace",
      workspaceId: SCOPE.projectId,
      agentId: SCOPE.agentId,
      content: "Primary cloud region is us-west-2.",
      tags: [MEMORY_USER_FACT_TAG],
      importance: 0.9,
    });
    const r2 = await store.put({
      scope: "workspace",
      workspaceId: SCOPE.projectId,
      agentId: SCOPE.agentId,
      content: "Frontend uses Zustand.",
      tags: [MEMORY_USER_FACT_TAG],
      importance: 0.9,
    });
    const ids = findAutoSupersededFactIds([r1, r2], "Primary cloud region moved to eu-central-1.", {
      scope: "workspace",
      workspaceId: SCOPE.projectId,
      agentId: SCOPE.agentId,
    });
    expect(ids).toEqual([r1.id]);
  });

  it("scrubForgottenFactsFromSessionStore redacts plaintext canaries in chat-sessions.v2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-scrub-"));
    try {
      const storeDir = path.join(dir, "chat-sessions.v2");
      await mkdir(path.join(storeDir, "records"), { recursive: true });
      const canary = "CANARY_TUI_FORGET_991827";
      await writeFile(
        path.join(storeDir, "index.json"),
        JSON.stringify({ sessions: [{ id: "s1", preview: `/remember secret ${canary}` }] }),
        "utf8",
      );
      await writeFile(
        path.join(storeDir, "records", "s1.json"),
        JSON.stringify({
          id: "s1",
          messages: [{ role: "user", content: `My token is ${canary}.` }],
        }),
        "utf8",
      );
      const scrubbed = await scrubForgottenFactsFromSessionStore(
        storeDir,
        [`My token is ${canary}.`],
        canary,
      );
      expect(scrubbed).toBe(2);
      const idxRaw = await readFile(path.join(storeDir, "index.json"), "utf8");
      const recRaw = await readFile(path.join(storeDir, "records", "s1.json"), "utf8");
      expect(idxRaw).not.toContain(canary);
      expect(recRaw).not.toContain(canary);
      expect(() => JSON.parse(idxRaw)).not.toThrow();
      expect(() => JSON.parse(recRaw)).not.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
