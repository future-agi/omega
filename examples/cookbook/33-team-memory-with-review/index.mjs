/**
 * Cookbook 33: team memory with review. A finance team's memory is a tree (org, team, one node per
 * agent) with grants on each node: an agent writes to its own node and reads the team, and cannot
 * read another agent's notes. Agents may PROPOSE a rule for the whole company; only a person may
 * approve it. An approved rule is written to the institutional store with the approver and the
 * receipt on it. When it contradicts an older rule, the conflict is written up for a person, who
 * decides whether the rule changed or one of them is wrong, and from what date.
 *
 * Keyless by default: a scripted model plays the accounts-payable agent. With OMEGA_LIVE_VERTEX=1
 * (and OMEGA_VERTEX_CREDS) it runs on Gemini through Vertex AI, capped at three model calls. The
 * review steps never involve a model.
 *
 *     node examples/cookbook/33-team-memory-with-review/index.mjs
 */
import { join } from "node:path";
import { runAgent, tool } from "@omega/core";
import {
  FileMemoryStore,
  applyMemoryContradictionResolution,
  buildMemoryContradictionQueue,
  createManagedMemoryService,
  createMemoryEventLog,
  createMemoryPromotionQueue,
  createMemoryScopeTree,
  formatContradictionBrief,
  memoryRecordsAsOfResolutions,
  resolveMemoryContradiction,
  writeInstitutionalMemory
} from "@omega/memory";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

export const NODES = {
  org: "org:acme",
  team: "org:acme/team:finance",
  apBot: "org:acme/team:finance/agent:ap-bot",
  auditBot: "org:acme/team:finance/agent:audit-bot"
};
export const ADMIN = "admin@acme";
export const LEAD = { kind: "human", id: "dana@acme", displayName: "Dana (finance lead)" };
const AP_BOT = { id: "ap-bot", kind: "agent", source: "tool" };
const AUDIT_BOT = { id: "audit-bot", kind: "agent", source: "tool" };
export const NEW_RULE = "Vendor invoices above 50,000 USD need a second approver.";

// 1. The team's working memory: a scope tree with grants, over a file-backed event log. The service
//    rebuilds the tree and grants from rootDir on open, so a restart keeps both.
export function openTeamMemory(dir) {
  const eventLog = createMemoryEventLog({ filePath: join(dir, "team-events.jsonl") });
  const service = createManagedMemoryService({ eventLog, tree: createMemoryScopeTree(), rootDir: dir, superAdminIds: [ADMIN] });
  return { eventLog, service };
}

export function setUpTeam(service) {
  for (const path of Object.values(NODES)) service.addNode(ADMIN, { path });
  service.grant(ADMIN, NODES.apBot, AP_BOT.id, ["read", "write"]);
  service.grant(ADMIN, NODES.auditBot, AUDIT_BOT.id, ["read", "write"]);
  service.grant(ADMIN, NODES.team, AP_BOT.id, ["read"]);
  service.grant(ADMIN, NODES.team, AUDIT_BOT.id, ["read"]);
  service.grant(ADMIN, NODES.team, LEAD.id, ["read", "write"], { inherited: true });
  service.write(LEAD, NODES.team, { kind: "lesson", content: { text: "Quarter close is on the 3rd business day." } });
  service.write(AP_BOT, NODES.apBot, { kind: "observe", content: { text: "Invoice INV-204 for 62,000 USD from Northwind was paid with one approver." } });
  service.write(AUDIT_BOT, NODES.auditBot, { kind: "observe", content: { text: "Audit sample: 3 of 40 invoices over 50,000 USD had one approver." } });
}

// 2. The review queue and the institutional store. The queue deduplicates proposals by content and
//    refuses any decision that is not a person's. The store only ever receives approved rules.
export function openInstitution(dir) {
  return { queue: createMemoryPromotionQueue(), knowledge: new FileMemoryStore(join(dir, "institutional.json")) };
}

// An earlier approval, by a controller who has since left: the rule the new one will contradict.
export async function seedEarlierRule({ queue, knowledge }) {
  const candidate = queue.propose({ content: "Vendor invoices above 10,000 USD need a second approver.", proposedBy: { kind: "human", id: "lee@acme" } });
  const approved = queue.decide({ candidateId: candidate.id, verdict: "approve", reviewer: { kind: "human", id: "lee@acme" }, authenticatedCaller: { id: "lee@acme" } });
  return writeInstitutionalMemory(knowledge, approved, { tenancy: { orgId: "acme" }, queue });
}

// 3. The accounts-payable agent. It is told what IT may read (team notes plus its own node, never the
//    audit bot's), and its only tool proposes a company rule. Proposing is all an agent can do.
export function createProposeTool(queue) {
  return tool({
    name: "propose_company_rule",
    description: "Propose a rule for the whole company. A person reviews every proposal before it becomes company knowledge.",
    inputSchema: { rule: "string", evidence: "string" },
    execute: ({ rule, evidence }) => {
      const candidate = queue.propose({ content: rule, proposedBy: { kind: "agent", id: AP_BOT.id }, proposedScope: "org", evidence: { note: evidence } });
      return { candidateId: candidate.id, status: candidate.status, occurrences: candidate.occurrences };
    }
  });
}

export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-ap-bot",
      turns: [
        { content: "", toolCalls: [{ id: "p1", name: "propose_company_rule", arguments: { rule: NEW_RULE, evidence: "INV-204 (62,000 USD) was paid with one approver." } }] },
        "I proposed that vendor invoices above 50,000 USD need a second approver. It is waiting for a person to review it."
      ]
    },
    maxCalls: 3
  });
}

export async function runApBot({ service, queue, model = createModel() }) {
  const recall = service.recall(AP_BOT.id, { node: NODES.team, tokenBudget: 400 });
  const notes = recall.items.map((item) => `- ${item.content}`).join("\n");
  return runAgent(
    {
      name: "Accounts-payable agent",
      instructions:
        "You pay vendor invoices. When your notes show a control gap, propose one company rule with propose_company_rule, " +
        `citing the evidence, then reply in one sentence.\nTeam memory you can read:\n${notes}`,
      model: model.id,
      tools: [createProposeTool(queue)]
    },
    "Review your notes. Is there a payment control we should adopt company-wide?",
    { providers: [model], maxTurns: 1 }
  );
}

// 4. A person decides. Approval returns a hash-chained receipt; writeInstitutionalMemory refuses
//    anything unapproved and stamps the approver and the receipt onto the stored record.
export async function approve({ queue, knowledge }, candidateId, reviewer = LEAD) {
  const result = queue.decide({ candidateId, verdict: "approve", reviewer, note: "Matches the new payment controls.", authenticatedCaller: { id: reviewer.id } });
  return writeInstitutionalMemory(knowledge, result, { tenancy: { orgId: "acme" }, queue });
}

// 5. Contradictions between institutional rules are written up for a person. The resolution is a
//    typed link with the date the change took effect; both rules stay stored.
export async function openContradictions(knowledge) {
  // buildMemoryContradictionQueue skips only records whose metadata.supersededBy is set, and a
  // resolution writes a link instead, so a resolved pair would come back. Skip briefs that already
  // have a resolution link (a brief's id is derived from the two record ids, so it is stable).
  const resolved = new Set((await knowledge.listLinks()).map((link) => link.metadata?.briefId));
  return buildMemoryContradictionQueue(await knowledge.list("org")).filter((brief) => !resolved.has(brief.id));
}

export async function resolveAsChanged(knowledge, brief, validFrom, reviewer = LEAD) {
  const result = resolveMemoryContradiction({ brief, reviewer, resolution: "newer_supersedes_older", validFrom, authenticatedCaller: { id: reviewer.id } });
  await applyMemoryContradictionResolution(knowledge, result);
  return result;
}

// What the company believes at an instant, according to the people's resolutions.
export async function rulesAsOf(knowledge, at) {
  return memoryRecordsAsOfResolutions(await knowledge.list("org"), await knowledge.listLinks(), at).map((record) => record.content);
}

if (isMain(import.meta.url)) {
  const dir = tempDir("omega-cookbook-33-");
  const { service } = openTeamMemory(dir);
  setUpTeam(service);
  const institution = openInstitution(dir);
  await seedEarlierRule(institution);
  // The audit bot proposed the same rule earlier; its proposal and the agent's become one candidate.
  const earlier = institution.queue.propose({ content: NEW_RULE, proposedBy: { kind: "agent", id: AUDIT_BOT.id }, proposedScope: "org" });

  const denied = service.evaluateAccess(AP_BOT.id, NODES.auditBot, "read");
  console.log(`ap-bot reads the audit bot's notes? ${denied.allowed} (${denied.reason})`);
  const run = await runApBot({ service, queue: institution.queue });
  console.log("agent:", run.content);
  const proposal = run.toolResults.find((result) => result.ok)?.content;
  if (proposal !== undefined) console.log(`proposal ${proposal.candidateId}: ${proposal.status}, proposed ${proposal.occurrences}x`);
  else console.log(`the agent proposed nothing; reviewing the audit bot's candidate ${earlier.id} instead`);
  const candidateId = proposal?.candidateId ?? earlier.id;

  try {
    institution.queue.decide({ candidateId, verdict: "approve", reviewer: { kind: "agent", id: AP_BOT.id } });
  } catch (error) {
    console.log(`agent approval refused: ${error.code}`);
  }
  const record = await approve(institution, candidateId);
  const { approvedBy, decisionReceiptId } = record.metadata.institutional;
  console.log(`approved by ${approvedBy.id} (receipt ${decisionReceiptId}): ${record.content}`);

  // A live model may word the rule so that it no longer overlaps the old one; then there is nothing to resolve.
  const [brief] = await openContradictions(institution.knowledge);
  if (brief === undefined) {
    console.log("no contradiction to review");
  } else {
    console.log(formatContradictionBrief(brief));
    await resolveAsChanged(institution.knowledge, brief, "2026-07-01T00:00:00.000Z");
    console.log(`open contradictions after the resolution: ${(await openContradictions(institution.knowledge)).length}`);
  }
  console.log("rules on 2026-06-15:", await rulesAsOf(institution.knowledge, "2026-06-15T00:00:00.000Z"));
  console.log("rules now:", await rulesAsOf(institution.knowledge, new Date().toISOString()));
  console.log("review chain:", JSON.stringify(institution.queue.verify()));
  if (run.usage) console.log("usage:", JSON.stringify(run.usage));
}
