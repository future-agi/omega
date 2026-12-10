/**
 * Cookbook 32: time travel and expiring lessons. An expense auditor answers "was this refusal right
 * at the time?" by asking memory what it said on a past date, not what it says today. When one of its
 * tool calls fails, the failure becomes an operational lesson: deduplicated, ranked below taught
 * policy, and set to expire after 14 days. The next session is told the live lessons only, and a
 * purge removes expired ones from disk (dry run first).
 *
 * Keyless by default: a scripted model plays the auditor. With OMEGA_LIVE_VERTEX=1 (and
 * OMEGA_VERTEX_CREDS) it runs on Gemini through Vertex AI, capped at three model calls.
 *
 *     node examples/cookbook/32-time-travel-and-expiring-lessons/index.mjs
 */
import { join } from "node:path";
import { failureMemoryFromToolResult, runAgent, tool } from "@omega/core";
import {
  FileMemoryStore,
  createBitemporalEnvelope,
  planExpiredPurge,
  purgeExpired,
  readBitemporalEnvelope,
  recordOperationalLesson
} from "@omega/memory";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, toolOutputs } from "@omega/core/testing";

const TENANT = { scopes: ["workspace"], workspaceId: "acme" };
export const AGENT_ID = "expense-auditor";
const DAY_MS = 24 * 60 * 60 * 1000;

// 1. Policy history with two time axes. The limit was raised to 12,000 USD with effect from
//    2026-01-01 (valid time), but nobody entered it until 2026-03-05 (transaction time). Neither
//    record is deleted: the old one is closed on both axes and points at its successor.
export async function seedPolicyHistory(store) {
  const put = (content) => store.put({ ...TENANT, scope: "workspace", content, tags: ["policy"], importance: 0.9 });
  const old = await put("Expenses up to 5,000 USD need one approver; above that, two.");
  const current = await put("Expenses up to 12,000 USD need one approver; above that, two.");
  await store.applyTemporalEnvelope(old.id, createBitemporalEnvelope({
    validFrom: "2025-01-01T00:00:00.000Z", validTo: "2026-01-01T00:00:00.000Z",
    recordedAt: "2025-01-01T00:00:00.000Z", invalidatedAt: "2026-03-05T00:00:00.000Z",
    supersededBy: current.id, coverage: "asserted"
  }));
  await store.applyTemporalEnvelope(current.id, createBitemporalEnvelope({
    validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-03-05T00:00:00.000Z",
    supersedes: old.id, coverage: "asserted"
  }));
}

// 2. The auditor's tool asks memory about one date on both axes. `asOf.validTime` alone means "what
//    memory said that day" (transactionTime defaults to validTime); adding transactionTime: now means
//    "what we know today was in force that day".
export function createPolicyAsOfTool(store) {
  return tool({
    name: "policy_as_of",
    description: "The expense approval policy on a date (YYYY-MM-DD): what memory said that day, and what we now know was in force.",
    inputSchema: { date: "string" },
    execute: async ({ date }) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`date must be YYYY-MM-DD, got "${date}"`);
      const day = `${date}T12:00:00.000Z`;
      const ask = async (asOf) => {
        const [hit] = await store.search({ ...TENANT, text: "expense approval policy approver", limit: 1, asOf });
        return hit === undefined ? null : { rule: hit.record.content, recordedAt: readBitemporalEnvelope(hit.record.metadata)?.recordedAt };
      };
      return {
        date,
        onRecordThen: await ask({ validTime: day }),
        inForceThen: await ask({ validTime: day, transactionTime: new Date().toISOString() })
      };
    }
  });
}

// 3. The model. The scripted auditor first passes a date in the wrong format (the tool throws), then
//    retries with an ISO date, then answers from the result. Live runs pass maxTurns: 1 (three calls at most).
export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-expense-auditor",
      turns: [
        { content: "", toolCalls: [{ id: "c1", name: "policy_as_of", arguments: { date: "1 Feb 2026" } }] },
        { content: "", toolCalls: [{ id: "c2", name: "policy_as_of", arguments: { date: "2026-02-01" } }] },
        (request) => {
          const { onRecordThen, inForceThen } = toolOutputs(request).at(-1).output;
          return {
            content:
              `On 2026-02-01 memory said: "${onRecordThen.rule}" So refusing 7,000 USD with one approver followed the policy on record. ` +
              `The rule in force that day was "${inForceThen.rule}", but it was only recorded on ${inForceThen.recordedAt.slice(0, 10)}.`
          };
        }
      ]
    },
    maxCalls: 3
  });
}

// 4. The agent. Its instructions carry the live lessons from earlier runs (see lessonsFor).
export async function runAuditor({ store, lessons = [], model = createModel(), maxTurns }) {
  const lessonBlock = lessons.length > 0 ? `\nLessons from earlier runs:\n${lessons.map((lesson) => `- ${lesson}`).join("\n")}` : "";
  return runAgent(
    {
      name: "Expense auditor",
      instructions:
        "You audit expense decisions. Call policy_as_of for the date in question before you answer, then answer in two sentences: " +
        "what the policy on record said that day, and whether the rule in force was recorded later." + lessonBlock,
      model: model.id,
      tools: [createPolicyAsOfTool(store)]
    },
    "On 2026-02-01 our agent refused a 7,000 USD expense that had one approver. Was that consistent with policy at the time?",
    { providers: [model], ...(maxTurns !== undefined ? { maxTurns } : {}) }
  );
}

// 5. Learn from the run. Each failed tool call is distilled into an "AVOID: ..." lesson and stored as
//    an operational lesson: agent scope, importance halved, expiresAt 14 days out, and an identical
//    lesson refreshes the existing record instead of adding a copy.
export async function learnFromRun(store, run, { now } = {}) {
  const learned = [];
  for (const result of run.toolResults) {
    if (result.ok) continue;
    const lesson = failureMemoryFromToolResult(result);
    if (lesson === undefined) continue;
    learned.push(await recordOperationalLesson(store, { ...lesson, agentId: AGENT_ID, ...(now !== undefined ? { now } : {}) }));
  }
  return learned;
}

// 6. What the next session is told: a normal recall over the agent's scope. Recall skips any record
//    whose metadata.expiresAt has passed, so an expired lesson is never shown, though it is still stored.
export async function lessonsFor(store) {
  const hits = await store.search({ text: "AVOID policy_as_of", scopes: ["agent"], agentId: AGENT_ID, limit: 5 });
  return hits.map((hit) => hit.record.content);
}

if (isMain(import.meta.url)) {
  const store = new FileMemoryStore(join(tempDir("omega-cookbook-32-"), "memory.json"));
  await seedPolicyHistory(store);
  // A lesson an earlier run learned 20 days ago, about an outage that is over. Back-dated with `now`.
  await recordOperationalLesson(store, {
    content: "AVOID: command `export_report` FAILED with error `503 Service Unavailable` — try an alternative.",
    tags: ["failure"], importance: 0.9, agentId: AGENT_ID, now: () => Date.now() - 20 * DAY_MS
  });

  const run = await runAuditor({ store, lessons: await lessonsFor(store), ...(isLive() ? { maxTurns: 1 } : {}) });
  console.log("answer:", run.content);
  for (const result of run.toolResults) {
    console.log(`tool ${result.name} ok=${result.ok} ->`, result.ok ? JSON.stringify(result.content) : result.error);
  }

  for (const learned of await learnFromRun(store, run)) {
    console.log(`learned (${learned.outcome}, seen ${learned.occurrences}x, importance ${learned.record.importance}, scope ${learned.record.scope}): ${learned.record.content}`);
  }
  console.log("next session is told:");
  for (const lesson of await lessonsFor(store)) console.log(`  - ${lesson}`);

  const plan = await planExpiredPurge(store);
  const dryRun = await purgeExpired(store);
  const applied = await purgeExpired(store, { apply: true });
  console.log(`expired lessons: ${plan.candidates.length} of ${plan.candidates.length + plan.liveInScope}; dry run deleted ${dryRun.deleted}; apply deleted ${applied.deleted}`);
  console.log(`agent-scope records left: ${(await store.list("agent")).length}`);
  if (run.usage) console.log("usage:", JSON.stringify(run.usage));
}
