// The Challenges of "Share your agent, team or skill": each solution runs keyless on the scripted
// model, and each test checks the change the challenge asks for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LANGUAGES, translate } from "../01-team.ts";
import { REPLIES, scriptedModel } from "../02-no-key.ts";
import { CAPTION } from "../06-record.ts";
import { SPANISH, checkThree, main as addSpanish } from "./01-add-spanish.ts";
import { FIRST_DE_DRAFT, checkEnglish, main as refuseEnglish } from "./02-refuse-english.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));
const root = { id: "n1", goal: "Translate the app strings", depth: 0, status: "solving" as const, attempts: 0, childIds: [] };
const draft = (lang: string, output: string) => ({ ...root, id: "n2", depth: 1, goal: `Translate into ${lang}`, output });

test("challenge 1: three languages split into three parallel tasks, and all three are verified", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { tree, lines: drawn } = await addSpanish();
  assert.equal(tree.verified, true);
  assert.deepEqual(drawn.slice(0, 4), [
    "▸ Translate the app strings: split, children=3/3 concurrency=3 parallel=true",
    "  ▸ Translate into fr",
    "  ▸ Translate into de",
    "  ▸ Translate into es"
  ], "the three tasks start before any draft is checked");
  assert.deepEqual(drawn.slice(4, 8), [
    "  ✗ Translate into fr: failed your check",
    "  ✓ Translate into de: passed your check",
    "  ✓ Translate into es: passed your check",
    "  ✓ Translate into fr: passed your check"
  ]);
  assert.equal(drawn.at(-1), "✓ Translate the app strings: verified by composition");
  assert.equal(lines(log)[0], CAPTION, "the recording of a scripted run starts with its caption");
  assert.deepEqual((tree.root.output as Record<string, string>).es, SPANISH);
  assert.deepEqual(lines(log).slice(-4), [
    "fr verified after 2 attempts, first draft rejected: fr cart drops {count}",
    "de verified after 1 attempt",
    "es verified after 1 attempt",
    "all verified by composition: every placeholder kept"
  ]);
});

test("challenge 1: in your own copy, adding es to LANGUAGES and REPLIES is the whole change", async () => {
  const replies = REPLIES as Record<string, string>;
  LANGUAGES.push("es"); // the two edits the page names, made in memory for this test only
  replies.es = SPANISH;
  try {
    const { tree } = await translate(scriptedModel().provider);
    assert.equal(tree.verified, true);
    assert.deepEqual(Object.keys(tree.root.output as Record<string, string>), ["fr", "de", "es"]);
    assert.equal(tree.nodes.filter((node) => node.depth === 1).length, 3);
  } finally {
    LANGUAGES.pop();
    delete replies.es;
  }
  assert.deepEqual(LANGUAGES, ["fr", "de"]);
});

test("challenge 1: the joined drafts need a Spanish draft too", async () => {
  const joined = { fr: REPLIES.fr!, de: REPLIES.de! };
  assert.deepEqual(await checkThree({ ...root, output: joined }), {
    verdict: "fail",
    evidence: "es has no cart; es has no greeting; es has no shipping",
    certificateKind: "execute"
  });
  assert.equal((await checkThree({ ...root, output: { ...joined, es: SPANISH } })).verdict, "pass");
  assert.equal((await checkThree(draft("es", SPANISH.replace("{count} ", "")))).evidence, "es cart drops {count}");
});

test("challenge 2: the check refuses a string left in English, and still refuses a dropped placeholder", async () => {
  const english = await checkEnglish(draft("de", FIRST_DE_DRAFT));
  assert.deepEqual(english, { verdict: "fail", evidence: "de greeting is still in English", certificateKind: "execute" });
  const both = await checkEnglish(draft("de", FIRST_DE_DRAFT.replace("{count} ", "")));
  assert.equal(both.evidence, "de cart drops {count}; de greeting is still in English");
  assert.equal((await checkEnglish(draft("de", REPLIES.de!))).verdict, "pass");
  const joined = await checkEnglish({ ...root, output: { fr: REPLIES.fr!, de: FIRST_DE_DRAFT } });
  assert.equal(joined.evidence, "de greeting is still in English", "the joined drafts get the rule too");
});

test("challenge 2: the team sends the English greeting back, and the retry passes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { tree, rejected } = await refuseEnglish();
  assert.equal(tree.verified, true);
  assert.deepEqual(Object.fromEntries(rejected), {
    "Translate into fr": "fr cart drops {count}",
    "Translate into de": "de greeting is still in English"
  });
  assert.deepEqual(lines(log), [
    "fr verified after 2 attempts, first draft rejected: fr cart drops {count}",
    "de verified after 2 attempts, first draft rejected: de greeting is still in English",
    "all verified by composition: every placeholder kept"
  ]);
});
