import { InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  findForgetTargets,
  forgetUserFactsReport,
  listProjectMemoryRecords,
  rememberVerifiedUserFact,
  restoreForgottenRecords,
  searchProjectMemoryRecords,
  type MemoryProjectScope
} from "./memory-operator.js";

// the operator verbs (/remember, /memory, /recall, /forget in the TUI and line mode, and memory_status)
// keep one user's facts and session records away from another user of the same project.
const dana: MemoryProjectScope = { projectId: "acme", sessionId: "s-1", agentId: "omega-chat", userId: "dana" };
const lee: MemoryProjectScope = { projectId: "acme", sessionId: "s-1", agentId: "omega-chat", userId: "lee" };
const nobody: MemoryProjectScope = { projectId: "acme", sessionId: "s-1", agentId: "omega-chat" };

async function seeded(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore();
  const result = await rememberVerifiedUserFact(store, "The user's dog is named Biscuit.", dana, "slash-remember");
  expect(result.ok).toBe(true);
  // A raw turn of dana's in the same session id, stamped with her owner (runtime automatic write).
  await store.put({ scope: "session", sessionId: "s-1", ownerId: "dana", agentId: "omega-chat", workspaceId: "acme", content: "My cat is Pepper.", tags: ["conversation"], importance: 0.5 });
  return store;
}

describe("slash memory verbs with --user", () => {
  it("/remember with --user dana writes one scope-user record with ownerId dana and workspaceId acme", async () => {
    const store = await seeded();
    const facts = (await store.list()).filter((record) => record.content.includes("Biscuit"));
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ scope: "user", ownerId: "dana", workspaceId: "acme" });
  });

  it("/remember with no user writes scope workspace with no owner (BASE shape)", async () => {
    const store = new InMemoryMemoryStore();
    await rememberVerifiedUserFact(store, "The build uses pnpm.", nobody, "slash-remember");
    const [record] = await store.list();
    expect(record).toMatchObject({ scope: "workspace", workspaceId: "acme" });
    expect(record?.ownerId).toBeUndefined();
  });

  it("/memory lists dana's fact and session turn for dana, none of them for lee or a chat with no user", async () => {
    const store = await seeded();
    const contents = async (ctx: MemoryProjectScope) => (await listProjectMemoryRecords(store, ctx)).map((record) => record.content);
    expect(await contents(dana)).toEqual(expect.arrayContaining(["The user's dog is named Biscuit.", "My cat is Pepper."]));
    expect(await contents(lee)).toEqual([]);
    expect(await contents(nobody)).toEqual([]);
  });

  it("/recall finds dana's fact for dana only", async () => {
    const store = await seeded();
    expect((await searchProjectMemoryRecords(store, "Biscuit", dana)).map((record) => record.content)).toContain("The user's dog is named Biscuit.");
    expect(await searchProjectMemoryRecords(store, "Biscuit", lee)).toEqual([]);
    expect(await searchProjectMemoryRecords(store, "Pepper", lee)).toEqual([]);
  });

  it("/forget by lee erases nothing of dana's; /forget by dana erases her fact", async () => {
    const store = await seeded();
    expect(await findForgetTargets(store, "Biscuit", lee)).toEqual([]);
    const leeReport = await forgetUserFactsReport(store, "Biscuit", lee);
    expect(leeReport.erased).toEqual([]);
    expect((await store.list()).some((record) => record.content.includes("Biscuit"))).toBe(true);
    const danaReport = await forgetUserFactsReport(store, "Biscuit", dana);
    expect(danaReport.erased).toHaveLength(1);
    expect((await store.list()).some((record) => record.content.includes("Biscuit"))).toBe(false);
  });
});

it("forgets one whole fact and no other one that has its words, and brings it back", async () => {
  const store = new InMemoryMemoryStore();
  for (const fact of ["I like tea", "I like tea with milk"])
    expect((await rememberVerifiedUserFact(store, fact, nobody, "slash-remember")).ok).toBe(true);
  const facts = async () => (await store.list()).map((record) => record.content).sort();
  expect(await facts()).toEqual(["I like tea", "I like tea with milk"]);
  const report = await forgetUserFactsReport(store, "I like tea", nobody, { isWhole: true });
  // Not confirmed as gone everywhere: the other fact has these words, and it stays on purpose.
  expect(report.erased.map(({ content, verified }) => [content, verified])).toEqual([["I like tea", false]]);
  expect(report.leftLines ?? []).toEqual([]);
  expect(await facts()).toEqual(["I like tea with milk"]);
  await restoreForgottenRecords(store, report.snapshots ?? [], nobody);
  expect(await facts()).toEqual(["I like tea", "I like tea with milk"]);
  await forgetUserFactsReport(store, "I like tea", nobody);
  expect(await facts()).toEqual([]); // typed, it is a search, and the preview shows both
});

it("finds the one whole fact among many that share its words", async () => {
  const store = new InMemoryMemoryStore();
  const others = Array.from({ length: 45 }, (_, at) => `I like tea number ${at} from the shop.`);
  for (const fact of ["I like tea", ...others, "I like tea a lot"])
    expect((await rememberVerifiedUserFact(store, fact, nobody, "slash-remember")).ok).toBe(true);
  const report = await forgetUserFactsReport(store, "I like tea", nobody, { isWhole: true });
  expect(report.erased.map(({ content }) => content)).toEqual(["I like tea"]);
  const left = (await store.list()).map((record) => record.content);
  expect(left.sort()).toEqual([...others, "I like tea a lot"].sort());
  await restoreForgottenRecords(store, report.snapshots ?? [], nobody);
  expect(await store.list()).toHaveLength(47);
  expect((await forgetUserFactsReport(store, "I like te", nobody, { isWhole: true })).erased).toEqual([]);
  expect(await store.list()).toHaveLength(47);
});
