import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FORGET_MAX_MATCHES,
  MEMORY_USER_FACT_TAG,
  TUI_MEMORY_JSON_UNSUPPORTED,
  findForgetTargets,
  forgetUserFactsReport,
  forgetVerifiedUserFacts,
  formatTuiMemoryBoard,
  formatTuiMemorySearch,
  listProjectMemoryRecords,
  rememberVerifiedUserFact,
  scrubForgottenFactsFromSessionStore,
  searchProjectMemoryRecords,
  shownFacts,
  unusedFactsOf,
  userFactContents
} from "./memory-operator.js";
import { findAutoSupersededFactIds } from "./memory-supersede.js";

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
        JSON.stringify({ sessions: [{ id: "s1", preview: `/remember My token is ${canary}.` }] }),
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

describe("confirmed-forget session scrubbing, coexisting same-entity facts, and superseded display", () => {
  it("scrubs exact, pronoun-swapped, and distinctive-token recalled answers while preserving unrelated chats, timestamps, and 0o600 mode", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-scrub-"));
    try {
      const storeDir = path.join(dir, "chat-sessions.v2");
      await mkdir(path.join(storeDir, "records"), { recursive: true });
      const fact = "My favorite sailboat name is lagoon-7Q48.";
      const oldTimestamp = "2026-09-14T11:22:33.000Z";
      const matchingRecord = {
        id: "durable_run_hist_match",
        status: "succeeded",
        createdAt: "2026-09-14T11:00:00.000Z",
        updatedAt: oldTimestamp,
        input: { input: "What is my favorite sailboat name?", sessionId: "sess-hist" },
        metadata: {
          chatSavedAt: oldTimestamp,
          chatPreview: fact,
          transcript: [
            { role: "user", content: "What is my favorite sailboat name?" },
            { role: "assistant", content: "Your favorite sailboat name is lagoon-7Q48." },
            { role: "assistant", content: "The vessel is called lagoon-7Q48 and docked safely." },
          ],
        },
      };
      const unrelatedRecord = {
        id: "durable_run_unrelated",
        status: "succeeded",
        createdAt: "2026-09-10T09:00:00.000Z",
        updatedAt: "2026-09-10T09:05:00.000Z",
        input: { input: "Check docker-compose.yml", sessionId: "sess-other" },
        metadata: {
          chatSavedAt: "2026-09-10T09:05:00.000Z",
          transcript: [
            { role: "user", content: "Check docker-compose.yml" },
            { role: "assistant", content: "Use docker-compose.yml for local development." },
          ],
        },
      };
      const activeRecord = {
        id: "durable_run_active",
        status: "running",
        createdAt: "2027-01-02T00:00:00.000Z",
        updatedAt: "2027-01-02T00:01:00.000Z",
        input: { input: "What is my favorite sailboat name?", sessionId: "sess-active" },
        metadata: {
          chatSavedAt: "2027-01-02T00:01:00.000Z",
          transcript: [{ role: "assistant", content: "Your favorite sailboat name is lagoon-7Q48." }],
        },
      };
      const matchFile = path.join(storeDir, "records", "durable_run_hist_match.json");
      const unrelatedFile = path.join(storeDir, "records", "durable_run_unrelated.json");
      const activeFile = path.join(storeDir, "records", "durable_run_active.json");
      const unrelatedRaw = JSON.stringify(unrelatedRecord, null, 2);
      const activeRaw = JSON.stringify(activeRecord, null, 2);
      await writeFile(matchFile, JSON.stringify(matchingRecord, null, 2), { mode: 0o600 });
      await writeFile(unrelatedFile, unrelatedRaw, { mode: 0o600 });
      await writeFile(activeFile, activeRaw, { mode: 0o600 });

      const scrubbed = await scrubForgottenFactsFromSessionStore(
        storeDir,
        [fact],
        "sailboat",
        undefined,
        "durable_run_active",
      );
      expect(scrubbed).toBe(1);

      const parsedMatch = JSON.parse(await readFile(matchFile, "utf8")) as Record<string, unknown>;
      expect(JSON.stringify(parsedMatch)).not.toContain("lagoon-7Q48");
      expect(parsedMatch["createdAt"]).toBe("2026-09-14T11:00:00.000Z");
      expect(parsedMatch["updatedAt"]).toBe(oldTimestamp);
      expect((parsedMatch["metadata"] as Record<string, unknown>)["chatSavedAt"]).toBe(oldTimestamp);
      expect((await stat(matchFile)).mode & 0o777).toBe(0o600);

      // Unrelated chat remains 100% byte-identical.
      expect(await readFile(unrelatedFile, "utf8")).toBe(unrelatedRaw);
      // Active session file is not rewritten behind ChatSessionStoreV2's transcript sync.
      expect(await readFile(activeFile, "utf8")).toBe(activeRaw);

      // In-memory DurableRunStore fallback (no files at path) also scrubs cleanly.
      const runStore = new InMemoryDurableRunStore();
      const created = await runStore.create({
        agent: { id: "omega-chat", name: "omega-chat", instructions: "", model: "mock:test" },
        input: { input: fact, sessionId: "sess-mem" },
        metadata: {
          chatPreview: `/remember ${fact}`,
          chatSavedAt: "2027-01-02T00:00:00.000Z",
          transcript: [
            { role: "user", content: fact },
            { role: "assistant", content: "Your favorite sailboat name is lagoon-7Q48." },
            { role: "assistant", content: "Use docker-compose.yml." },
          ],
        },
      });
      const memScrubbed = await scrubForgottenFactsFromSessionStore(
        path.join(dir, "nonexistent-store.json"),
        [fact],
        "sailboat",
        runStore,
      );
      expect(memScrubbed).toBe(1);
      const updated = await runStore.get(created.id);
      expect(JSON.stringify(updated)).not.toContain("lagoon-7Q48");
      expect(JSON.stringify(updated?.metadata?.["transcript"])).toContain("Use docker-compose.yml.");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves coexisting facts about the same entity while superseding genuine updates and reporting replaced facts", async () => {
    const coexistingPairs: readonly [string, string][] = [
      ["Our API uses Postgres.", "Our API runs on port 8080."],
      ["My dog is called Rex.", "My dog is five years old."],
      ["My sister is allergic to nuts.", "My sister is visiting in May."],
      ["Payments service is owned by Dana.", "Payments service deploy moved to Friday."],
      ["The backend is written in Go.", "The backend is slow on Mondays."],
      ["Our database is Postgres 15.", "Our database is backed up nightly."],
      ["Our staging server uses nginx.", "Our staging server uses Ubuntu 22.04."],
      ["My manager is Dana.", "My manager is on holiday until Monday."],
      ["The release branch is main.", "The release branch is protected."],
      ["Our API gateway uses Kong.", "Our API gateway uses mutual TLS."],
      ["Our test database is on db2.", "Our test database is wiped every night."],
      ["My email is sam@example.com.", "My email is only for invoices."],
      ["We publish our packages to npm.", "We use pnpm, not npm."],
      ["Our standup is on Monday.", "We work from Monday to Friday."],
      ["Our frontend uses React.", "Our frontend uses Tailwind CSS."],
      ["My laptop is a ThinkPad.", "My laptop is encrypted with LUKS."],
      ["The billing queue is SQS.", "The billing queue is FIFO."],
      ["Our CEO is Marta.", "Our CEO is based in Zurich."],
      ["The cache server runs Redis.", "The cache server runs on Alpine Linux."],
      ["Our CI pipeline uses GitHub Actions.", "Our CI pipeline runs nightly."],
      ["My office is in Berlin.", "My office is closed on Fridays."],
      ["Our staging bucket is s3-stage-assets.", "Our staging bucket is public read."],
      ["The primary language is TypeScript.", "The primary language is strict-checked."],
      ["Our support channel is #help-ops.", "Our support channel is monitored 24/7."],
      ["Our orders service uses Kafka.", "Our invoices service moved from Kafka to SQS."],
      ["Our API uses Postgres.", "Our API now uses JWT for login."],
      ["Our data lives in Frankfurt.", "Our data lives in Postgres."],
      ["Our web server uses port 80.", "Our web server uses port 443."],
      ["My sister lives in Lyon.", "My sister lives at 12 Rue Moret."],
      ["Our team uses Slack.", "Our team moved standup from Slack to Zoom."],
      ["We use Postgres for orders.", "We moved the search index from Postgres to Elastic."],
      ["Our CI runs on GitHub.", "Our CI now runs on every push."],
    ];
    for (const [first, second] of coexistingPairs) {
      const store = new InMemoryMemoryStore();
      await rememberVerifiedUserFact(store, first, SCOPE, "slash");
      const superseded = findAutoSupersededFactIds(await listProjectMemoryRecords(store, SCOPE), second, {
        scope: "workspace",
        workspaceId: SCOPE.projectId,
        agentId: SCOPE.agentId,
      });
      expect(superseded, `should NOT supersede "${first}" when adding "${second}"`).toEqual([]);
    }

    const replacingPairs: readonly [string, string][] = [
      ["Production region is us-east-1.", "Production region is eu-west-3."],
      ["I live in Lisbon.", "I live in Porto."],
      ["I live in Lisbon.", "I moved to Porto."],
      ["We use yarn for packages.", "We switched from yarn to pnpm."],
      ["Our API runs on port 8080.", "Our API now runs on port 9090."],
      ["Our API port is 8080.", "Our API port is 9090."],
      ["Our billing uses Stripe.", "Our billing now uses Adyen."],
      ["Our theme is red.", "Our theme is now blue."],
      ["Our logo is red.", "Our logo is now green."],
      ["My sister lives in Paris.", "My sister is now in Goa."],
      ["The release date is May 10.", "The release date is May 24."],
      ["My email is sam@old.example.", "My email is sam@new.example."],
      ["My dog is called Rex.", "My dog is called Max."],
      ["Our standup is on Monday.", "Our standup is on Wednesday."],
      ["Our database is Postgres 15.", "Our database is now Postgres 16."],
      ["Our main test runner is Jest.", "Actually, our main test runner is Vitest, not Jest."],
      ["My manager is Dana.", "My manager is now Priya."],
      ["Staging URL is https://old.example.test.", "Staging URL is https://new.example.test."],
    ];
    for (const [older, newer] of replacingPairs) {
      const store = new InMemoryMemoryStore({ writeGate: { redactPii: false } });
      const r1 = await rememberVerifiedUserFact(store, older, SCOPE, "slash");
      const r2 = await rememberVerifiedUserFact(store, newer, SCOPE, "slash");
      expect(r2.ok, `save failed for "${newer}"`).toBe(true);
      expect(r2.replaced, `expected "${newer}" to replace "${older}"`).toEqual([older]);
      expect(r1.id).toBeDefined();
    }

    // Implicit turn saves must NEVER supersede explicitly /remember-saved facts, even with contrastive phrasing.
    const guardedStore = new InMemoryMemoryStore();
    await rememberVerifiedUserFact(guardedStore, "Our main test runner is Jest.", SCOPE, "slash-remember");
    const implicitSup = findAutoSupersededFactIds(
      await listProjectMemoryRecords(guardedStore, SCOPE),
      "Actually, our main test runner is Vitest, not Jest.",
      {
        scope: "workspace",
        workspaceId: SCOPE.projectId,
        agentId: SCOPE.agentId,
        allowSupersedeExplicit: false,
      },
    );
    expect(implicitSup).toEqual([]);
  });

  it("shownFacts, unusedFactsOf, and formatTuiMemoryBoard hide or label superseded facts", async () => {
    const store = new InMemoryMemoryStore();
    await rememberVerifiedUserFact(store, "Production region is us-east-1.", SCOPE, "slash");
    const r2 = await rememberVerifiedUserFact(store, "Production region is eu-west-3.", SCOPE, "slash");
    expect(r2.replaced).toEqual(["Production region is us-east-1."]);
    const records = await listProjectMemoryRecords(store, SCOPE);
    expect(shownFacts(records).map((r) => r.content)).toEqual(["Production region is eu-west-3."]);
    expect([...unusedFactsOf(records).entries()]).toEqual([]);
    const board = formatTuiMemoryBoard(records);
    expect(board).toContain("Production region is us-east-1. (replaced)");
    expect(board).toContain("Production region is eu-west-3.");
  });

  it("keeps unrelated historical chats byte-identical (even with shared topic words) for non-secret developer facts, while scrubbing declared secrets and quoted facts", async () => {
    const unrelatedCases: readonly [string, string][] = [
      ["Our staging region is eu-west-1.", "aws s3 ls --region eu-west-1 in staging"],
      ["All our files are saved as UTF-8.", "open(path, encoding='utf-8', newline='')"],
      ["Our base image is node22-alpine.", "FROM node22-alpine base image"],
      ["Our main database host is db-01.", "Run df -h on database host db-01 and db-02."],
      ["Our docs are at https://github.com/acme/handbook.", "git clone https://github.com/acme/handbook docs"],
      ["Default model for code reviews is Claude-4.", "compare claude-4 and gpt-4o for code reviews"],
      ["Our Postgres host is db-prod-01.", "how do I open a postgres shell? psql -h db-prod-01 -U app -d shop"],
      ["Our log bucket is acme-logs-2026.", "Sync the log bucket: aws s3 sync ./out s3://acme-logs-2026/out"],
      ["The login bug is tracked in SHOP-1482.", "SHOP-1482: keep the session after login"],
      ["Our fiscal year FY2027 starts in April.", "Budget memo FY2027, first draft for fiscal planning"],
      ["Our Kafka cluster is kafka-eu-01.", "kafka cluster --bootstrap-server kafka-eu-01:9092"],
      ["Our orders table is orders_2026.", "Query the orders table orders_2026"],
      ["Our base OS is Ubuntu-22.04.", "Upgrade Ubuntu-22.04 packages"],
      ["We patched CVE-2024-3094.", "Audit CVE-2024-3094 patch notes"],
      ["Our training GPU is RTX4090.", "Benchmark training throughput on RTX4090"],
      ["Issue is tracked in PROJ-1234.", "Close PROJ-1234 after merge"],
      ["API errors use RFC7807.", "Return RFC7807 problem details"],
      ["Test phone is iPhone15.", "Reproduce Safari scrolling bug on iPhone15"],
    ];
    for (const [forgottenFact, unrelatedLine] of unrelatedCases) {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-unrel-"));
      try {
        const storeDir = path.join(dir, "chat-sessions.v2");
        await mkdir(path.join(storeDir, "records"), { recursive: true });
        const unrelatedRec = {
          id: "durable_run_unrelated",
          status: "succeeded",
          createdAt: "2026-08-01T10:00:00.000Z",
          updatedAt: "2026-08-01T10:05:00.000Z",
          input: { input: unrelatedLine, sessionId: "sess-old" },
          metadata: {
            chatSavedAt: "2026-08-01T10:05:00.000Z",
            transcript: [
              { role: "user", content: unrelatedLine },
              { role: "assistant", content: `Ran: ${unrelatedLine}` },
            ],
          },
        };
        const file = path.join(storeDir, "records", "durable_run_unrelated.json");
        const before = JSON.stringify(unrelatedRec, null, 2);
        await writeFile(file, before, { mode: 0o600 });
        const stBefore = (await import("node:fs")).statSync(file);

        const scrubbed = await scrubForgottenFactsFromSessionStore(storeDir, [forgottenFact]);
        expect(scrubbed, `should not touch unrelated chat for "${forgottenFact}"`).toBe(0);
        expect(await readFile(file, "utf8")).toBe(before);
        const stAfter = (await import("node:fs")).statSync(file);
        expect(stAfter.mtimeMs).toBe(stBefore.mtimeMs);
        expect(stAfter.mode & 0o777).toBe(0o600);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    // Declared secrets and quoted facts scrub cleanly across parsed JSON closed chats AND input history!
    const secretCases: readonly [string, string, string][] = [
      ["My wifi password is swordfish99.", "type swordfish99 there", "swordfish99"],
      ["My passcode is hunter22.", "use hunter22 at the door", "hunter22"],
      ["My api key is bluefin-42.", "export KEY=bluefin-42", "bluefin-42"],
      ["My locker code is 4471-88.", "combo is 4471-88", "4471-88"],
      ["My backup bike lock code is cedar-9K24.", "Your backup bike lock code is cedar-9K24.", "cedar-9K24"],
      ["My badge is Q7731X.", "badge Q7731X at reception", "Q7731X"],
      ['My safe word is "blue heron".', 'Your safe word is "blue heron".', "blue heron"],
      ["The secret code for my sailboat is lagoon-7Q48.", "ah yes, lagoon-7Q48 it was", "lagoon-7Q48"],
    ];
    for (const [forgottenFact, savedReply, secretToken] of secretCases) {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-secret-"));
      try {
        const storeDir = path.join(dir, "chat-sessions.v2");
        await mkdir(path.join(storeDir, "records"), { recursive: true });
        const rec = {
          id: "durable_run_secret",
          status: "succeeded",
          createdAt: "2026-08-02T10:00:00.000Z",
          updatedAt: "2026-08-02T10:05:00.000Z",
          input: { input: "Check previous note", sessionId: "sess-sec" },
          metadata: {
            chatSavedAt: "2026-08-02T10:05:00.000Z",
            transcript: [
              { role: "user", content: "Check previous note" },
              { role: "assistant", content: savedReply },
            ],
          },
        };
        const file = path.join(storeDir, "records", "durable_run_secret.json");
        await writeFile(file, JSON.stringify(rec, null, 2), { mode: 0o600 });
        const scrubbed = await scrubForgottenFactsFromSessionStore(storeDir, [forgottenFact]);
        expect(scrubbed, `should scrub secret for "${forgottenFact}"`).toBe(1);
        expect(await readFile(file, "utf8")).not.toContain(secretToken);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    // Also verify scrubAfterConfirmedForgetImpl scrubs rephrased secret entries in chat-input-history.jsonl
    const histDir = await mkdtemp(path.join(tmpdir(), "omega-hist-sec-"));
    try {
      const { scrubAfterConfirmedForgetImpl } = await import("./session-forget-scrub.js");
      const { fileTuiInputHistoryStore, tuiInputHistoryFilePath } = await import("./tui/input-history-store.js");
      const env = { ...process.env, OMEGA_HOME: histDir } as NodeJS.ProcessEnv;
      const histFile = tuiInputHistoryFilePath(env);
      const store = fileTuiInputHistoryStore(histFile);
      store.append("unrelated postgres command psql -h db-prod-01");
      store.append("ah yes, cedar-9K24 it was");
      store.append("type swordfish99 there");
      await scrubAfterConfirmedForgetImpl(
        path.join(histDir, "chat-sessions.v2"),
        env,
        ["My backup bike lock code is cedar-9K24.", "My wifi password is swordfish99."],
        "lock code",
        undefined,
      );
      const raw = await readFile(histFile, "utf8");
      expect(raw).not.toContain("cedar-9K24");
      expect(raw).not.toContain("swordfish99");
      expect(raw).toContain("psql -h db-prod-01");
    } finally {
      await rm(histDir, { recursive: true, force: true });
    }
  });

  it("never extracts ordinary words from secret/code/key/lock/token/PIN facts, preserves unrelated chats & cross-project history, enforces word boundaries, scrubs trajectories.jsonl row-by-row, and scrubs index.json entry-by-entry", async () => {
    const {
      extractDistinctiveFactTokens,
      isExplicitSecretFact,
      scrubAfterConfirmedForgetImpl,
      scrubInMemoryHistoryWithMatchers,
    } = await import("./session-forget-scrub.js");
    const { fileTuiInputHistoryStore, tuiInputHistoryFilePath } = await import("./tui/input-history-store.js");

    // 1. All 25+ ordinary facts about code/key/token/lock/PIN/password return [] (zero cross-chat tokens)
    const ordinaryFacts = [
      "Our code style is Prettier.",
      "Our code uses tabs, not spaces.",
      "Our code host is GitHub.",
      "Our code lives in packages/app.",
      "Our lock file is pnpm-lock.yaml.",
      "Our password manager is 1Password.",
      "Our password hash is argon2.",
      "Our password rule is twelve letters.",
      "Our token limit is 8000.",
      "Our key metric is retention.",
      "My key contact is Priya.",
      "Our API key is stored in 1Password.",
      "The API key used for Stripe is kept in Vault.",
      "My password is stored in 1Password.",
      "Our Redis key prefix is shop.",
      "Our secret store is Doppler.",
      "Our secret manager is Vault.",
      "Our exit code is 2 on failure.",
      "Our status code is 422 for bad input.",
      "The key file is tls.key.",
      "Pin dependencies to exact versions.",
      "VS Code is my editor.",
      "Our primary key is uuid.",
      "Our error code is ERR_TIMEOUT.",
      "Our zip code is 94107.",
      "Default model for code reviews is Claude-4.",
    ];
    for (const fact of ordinaryFacts) {
      expect(extractDistinctiveFactTokens([fact]), `should not extract token from: ${fact}`).toEqual([]);
      expect(isExplicitSecretFact(fact), `should not classify as explicit secret: ${fact}`).toBe(false);
    }

    // 2. All explicit secret facts extract ONLY the exact secret value (never "code", "number", "word", "file", etc.)
    const secretExtractions: readonly [string, readonly string[]][] = [
      ["My locker code is 4471-88.", ["4471-88"]],
      ["My backup bike lock code is cedar-9K24.", ["cedar-9K24"]],
      ["My PIN number is 4471.", ["4471"]],
      ["The secret code for my sailboat is lagoon-7Q48.", ["lagoon-7Q48"]],
      ['My safe word is "blue heron".', ["blue heron"]],
      ["My safe word is heron.", ["heron"]],
      ["My wifi password is correct horse battery staple.", ["correct horse battery staple"]],
      ["My wifi password is swordfish99 and the network is Nest.", ["swordfish99"]],
      ["My passcode is hunter22.", ["hunter22"]],
      ["My api key is bluefin-42.", ["bluefin-42"]],
      ["My api key is rk_77aa.", ["rk_77aa"]],
      ["My access key is abc123def.", ["abc123def"]],
      ["My secret key is oak-tree-9.", ["oak-tree-9"]],
      ["My badge number is Q7731X.", ["Q7731X"]],
      ["My gate code is 20417.", ["20417"]],
      ["My alarm code is VELVET-4410.", ["VELVET-4410"]],
      ["My door PIN is 907.", []], // 3-digit PIN: same-chat only, NEVER cross-chat!
    ];
    for (const [fact, expected] of secretExtractions) {
      expect(extractDistinctiveFactTokens([fact]), `extraction mismatch for: ${fact}`).toEqual(expected);
      expect(isExplicitSecretFact(fact)).toBe(expected.length > 0);
    }

    // 3. For EVERY secret fact AND every ordinary fact, unrelated coding chat + cross-project history stay 100% byte-identical!
    const codingChatText =
      "please review this code, which file, line number, package manager and token limit? It uses tabs and lives on GitHub. Line 907 failed.";
    const crossProjectTyped = "refactor the code of the parser and check line 907";
    for (const [fact] of [...secretExtractions, ...ordinaryFacts.map((f): [string, readonly string[]] => [f, []])]) {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-forget-safe-"));
      try {
        const omegaHome = path.join(dir, "omega-home");
        const storeDir = path.join(dir, "ws", ".omega", "chat-sessions.v2");
        await mkdir(path.join(storeDir, "records"), { recursive: true });
        const unrelatedRec = {
          id: "durable_run_coding",
          status: "succeeded",
          createdAt: "2026-08-01T10:00:00.000Z",
          updatedAt: "2026-08-01T10:05:00.000Z",
          input: { input: codingChatText, sessionId: "sess-coding" },
          metadata: {
            chatSavedAt: "2026-08-01T10:05:00.000Z",
            transcript: [
              { role: "user", content: codingChatText },
              { role: "assistant", content: `Reviewed: ${codingChatText}` },
            ],
          },
        };
        const file = path.join(storeDir, "records", "durable_run_coding.json");
        const before = JSON.stringify(unrelatedRec, null, 2);
        await writeFile(file, before, { mode: 0o600 });
        const stBefore = (await import("node:fs")).statSync(file);

        const env = { ...process.env, OMEGA_HOME: omegaHome } as NodeJS.ProcessEnv;
        const histFile = tuiInputHistoryFilePath(env);
        fileTuiInputHistoryStore(histFile).append(crossProjectTyped);

        await scrubAfterConfirmedForgetImpl(storeDir, env, [fact], "secret", undefined);

        expect(await readFile(file, "utf8"), `unrelated chat damaged by "${fact}"`).toBe(before);
        const stAfter = (await import("node:fs")).statSync(file);
        expect(stAfter.mtimeMs).toBe(stBefore.mtimeMs);
        expect(stAfter.mode & 0o777).toBe(0o600);
        expect(await readFile(histFile, "utf8"), `cross-project history damaged by "${fact}"`).toContain(crossProjectTyped);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    // 4. 3-digit PIN scrubs in same-chat active history while staying untouched in unrelated old chats above
    const pinHistory = [
      { role: "user" as const, content: "What is my door PIN?" },
      { role: "assistant" as const, content: "It is 907." },
    ];
    expect(scrubInMemoryHistoryWithMatchers(pinHistory, ["My door PIN is 907."])).toBe(1);
    expect(pinHistory[1]!.content).toBe("It is [forgotten].");

    // 5. Word boundaries + no we->you in unrelated chats ("We use Git" / "We use Go" / "We use Jest")
    const boundaryCases: readonly [string, string][] = [
      ["We use Git.", "If you use GitHub, add a workflow file."],
      ["We use Go.", "When you use Google Docs, export to PDF."],
      ["We use Jest.", "When you use Jest in general advice, enable coverage."],
    ];
    for (const [fact, unrelatedAdvice] of boundaryCases) {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-forget-bound-"));
      try {
        const storeDir = path.join(dir, "chat-sessions.v2");
        await mkdir(path.join(storeDir, "records"), { recursive: true });
        const file = path.join(storeDir, "records", "durable_run_adv.json");
        const before = JSON.stringify(
          {
            id: "durable_run_adv",
            metadata: { transcript: [{ role: "assistant", content: unrelatedAdvice }] },
          },
          null,
          2,
        );
        await writeFile(file, before, { mode: 0o600 });
        expect(await scrubForgottenFactsFromSessionStore(storeDir, [fact])).toBe(0);
        expect(await readFile(file, "utf8")).toBe(before);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    // 6. trajectories.jsonl row-by-row scrub (scrubs swordfish99 row, keeps unrelated row intact & 0600)
    const trajDir = await mkdtemp(path.join(tmpdir(), "omega-forget-traj-"));
    try {
      const omegaHome = path.join(trajDir, "omega-home");
      const storeDir = path.join(trajDir, "ws", ".omega", "chat-sessions.v2");
      await mkdir(path.join(storeDir, "records"), { recursive: true });
      await mkdir(path.join(omegaHome, "trajectories"), { recursive: true });
      const wsTraj = path.join(trajDir, "ws", ".omega", "trajectories.jsonl");
      const homeTraj = path.join(omegaHome, "trajectories", "trajectories.jsonl");
      const lines =
        JSON.stringify({ id: "t1", goal: "how do I run tests?", outcomeSummary: "pnpm test" }) +
        "\n" +
        JSON.stringify({ id: "t2", goal: "so I type swordfish99 in the box?", outcomeSummary: "Yes, use swordfish99." }) +
        "\n";
      await writeFile(wsTraj, lines, { mode: 0o600 });
      await writeFile(homeTraj, lines, { mode: 0o600 });
      const env = { ...process.env, OMEGA_HOME: omegaHome } as NodeJS.ProcessEnv;
      await scrubAfterConfirmedForgetImpl(
        storeDir,
        env,
        ["My wifi password is swordfish99 and the network is Nest."],
        "wifi password",
        undefined,
      );
      for (const tf of [wsTraj, homeTraj]) {
        const after = await readFile(tf, "utf8");
        expect(after).not.toContain("swordfish99");
        expect(after).toContain("how do I run tests?");
        expect(after).toContain("so I type [forgotten] in the box?");
        expect((await import("node:fs")).statSync(tf).mode & 0o777).toBe(0o600);
      }
    } finally {
      await rm(trajDir, { recursive: true, force: true });
    }

    // 7. index.json entry-by-entry scrub: Chat A scrubbed, Chat B ("why is db-prod-01 slow today?") untouched!
    const idxDir = await mkdtemp(path.join(tmpdir(), "omega-forget-idx-"));
    try {
      const storeDir = path.join(idxDir, "chat-sessions.v2");
      await mkdir(path.join(storeDir, "records"), { recursive: true });
      const idxFile = path.join(storeDir, "index.json");
      await writeFile(
        idxFile,
        JSON.stringify(
          {
            protocol: "omega-chat-session-index/v1",
            updatedAt: "2026-08-02T10:00:00.000Z",
            entries: [
              {
                id: "chat-a",
                file: "chat-a.json",
                firstMessage: "Our Postgres host is db-prod-01.",
                lastMessage: "Confirmed db-prod-01.",
              },
              {
                id: "chat-b",
                file: "chat-b.json",
                firstMessage: "database latency",
                lastMessage: "why is db-prod-01 slow today?",
              },
            ],
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      const changed = await scrubForgottenFactsFromSessionStore(storeDir, [
        "Our Postgres host is db-prod-01.",
      ]);
      expect(changed).toBe(1);
      const parsedIdx = JSON.parse(await readFile(idxFile, "utf8")) as {
        entries: { id: string; firstMessage: string; lastMessage: string }[];
      };
      expect(parsedIdx.entries[0]!.firstMessage).not.toContain("db-prod-01");
      expect(parsedIdx.entries[0]!.lastMessage).not.toContain("db-prod-01");
      expect(parsedIdx.entries[1]!.lastMessage).toBe("why is db-prod-01 slow today?");
    } finally {
      await rm(idxDir, { recursive: true, force: true });
    }
  });

  it("model remember tool never silently drops coexisting facts and reports Replaced when explicit replaces is given", async () => {
    const { createChatMemoryTools } = await import("./memory-tools.js");
    const store = new InMemoryMemoryStore();
    const [rememberTool] = createChatMemoryTools({
      memory: store,
      workspaceId: SCOPE.projectId,
      agentId: SCOPE.agentId,
      getSessionId: () => SCOPE.sessionId,
    });
    const first = await rememberVerifiedUserFact(store, "Our orders service uses Kafka.", SCOPE, "slash");
    await rememberTool!.execute(
      { fact: "Our invoices service moved from Kafka to SQS." },
      {} as never,
    );
    const liveAfterAdd = shownFacts(await listProjectMemoryRecords(store, SCOPE)).map((r) => r.content);
    expect(liveAfterAdd).toContain("Our orders service uses Kafka.");
    expect(liveAfterAdd).toContain("Our invoices service moved from Kafka to SQS.");

    // Explicit `replaces` supersedes cleanly AND names the replaced fact in the tool result & note.
    const out = (await rememberTool!.execute(
      { fact: "Our orders service now uses RabbitMQ.", replaces: [first.id!] },
      {} as never,
    )) as Record<string, unknown>;
    expect(out["ok"]).toBe(true);
    expect(out["replacedFacts"]).toEqual(["Our orders service uses Kafka."]);
    expect(String(out["note"])).toContain("Replaced: Our orders service uses Kafka.");
  });
});
