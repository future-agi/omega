// The Challenges of "Build a chatbot that remembers": each solution runs keyless against recorded
// OpenAI replies, and each test checks the change the challenge asks for.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { FileMemoryStore } from "@future-agi/omega-core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { screenWrites } from "../03-keep-secrets-out.ts";
import { main as maskPasswords, openSealedStore, PASSWORD, strictMemory } from "./01-mask-passwords.ts";
import { main as changeAPreference, TURNS } from "./02-change-a-preference.ts";

const dirs: string[] = [];
const tempFile = () => {
  const dir = mkdtempSync(join(tmpdir(), "chatbot-challenge-"));
  dirs.push(dir);
  return join(dir, "memory.json");
};

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));

test("challenge 1: the password sentence is masked on disk; the default gate lets it through", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const reply = "I noted that you have a frequent-flyer account; I never keep passwords.";
  const exchanges = [replyExchange(MODELS.openai, { id: "p1", text: reply }, { tools: ["remember"], userIncludes: [PASSWORD] })];
  const file = tempFile();
  await withReplay({ exchanges }, () => maskPasswords(undefined, file));
  assert.deepEqual(lines(log), [
    `stored: My frequent-flyer [REDACTED:secret.password-sentence] | ${reply}`,
    '"tulip42" on disk: false'
  ]);

  const loose = screenWrites(new FileMemoryStore(tempFile()));
  const saved = await loose.put({ scope: "session", sessionId: "s1", ownerId: "maya", tags: [], importance: 0.3, content: PASSWORD });
  assert.equal(saved.content, PASSWORD, "the built-in detectors do not match a plain password sentence");
  const strict = await strictMemory(new FileMemoryStore(tempFile())).put({ scope: "session", sessionId: "s1", ownerId: "maya", tags: [], importance: 0.3, content: PASSWORD });
  assert.equal(strict.content, "My frequent-flyer [REDACTED:secret.password-sentence]");
});

test("challenge 2: the new meal preference replaces the old one", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const old = "Meal preference: vegetarian meals.";
  const fresh = "Meal preference: fish is fine.";
  const call = (id: string, fact: string) => ({ id, name: "remember", arguments: { fact } });
  const exchanges = [
    replyExchange(MODELS.openai, { id: "c1", toolCalls: [call("call_1", old)] }, { tools: ["remember"], userIncludes: [TURNS[0]!.text] }),
    replyExchange(MODELS.openai, { id: "c2", text: "Saved." }, { toolResultIncludes: ['"replaced":0'] }),
    replyExchange(MODELS.openai, { id: "c3", toolCalls: [call("call_2", fresh)] }, { tools: ["remember"], userIncludes: [TURNS[1]!.text] }),
    replyExchange(MODELS.openai, { id: "c4", text: "Updated." }, { toolResultIncludes: ['"replaced":1'] })
  ];
  const file = tempFile();
  await withReplay({ exchanges }, () => changeAPreference(undefined, file));
  assert.deepEqual(lines(log), [
    `saved: {"saved":true,"fact":"${old}","replaced":0}`,
    `saved: {"saved":true,"fact":"${fresh}","replaced":1}`,
    `maya's profile: ${fresh}`
  ]);
  // A plain delete: the old text is gone from recall but stays in the file's operation log.
  assert.ok(openSealedStore(file).includes("vegetarian"));
});
