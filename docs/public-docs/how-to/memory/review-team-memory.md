# Review team memory
<!-- page: type=how-to status=ready backed-by=examples/cookbook/33-team-memory-with-review applies-to=sdk -->

Share memory across a team of agents, where each agent reads only what it is granted and a rule reaches company-wide memory only after a person approves it.

## When to use

- **Several agents share memory** and each reads only what it is granted ([steps](#steps)).
- **A rule must be approved by a person** before it becomes company-wide ([A person approves](#a-person-approves)).
- **Contradicting rules must be resolved,** not both kept ([A person resolves the contradiction](#a-person-resolves-the-contradiction)).

## When not to use

- **One agent and one user.** Plain user memory is enough ([Remember a user](remember-a-user.md)).
- **A check, not a person, decides what is true** ([Store only verified claims](store-only-verified-claims.md)).

## Before you start

- A built checkout: [Installation](../../get-started/installation.md).
- Read [Team memory](../../memory/team-memory.md) first. It documents the scope tree, the grants, the promotion queue and the contradiction queue this page uses.
- No API key. The recipe runs a scripted model; the review steps do not call a model.

## Steps

<!-- steps -->
### Open the team's memory

`createManagedMemoryService` keeps a tree of memory nodes (org, team, one node per agent) and the grants on each, over a file-backed event log. It rebuilds the tree and grants from `rootDir` when it opens, so a restart keeps both. `superAdminIds` names who may add nodes and grant rights; with none, every admin call throws `MMS_NOT_ADMIN`. See [`ManagedMemoryServiceOptions`](../../memory/team-memory.md#managedmemoryserviceoptions).

<!-- include: examples/cookbook/33-team-memory-with-review/index.mjs#L15-L51 -->
```js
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
```

### Grant each agent its own node

Each agent reads and writes its own node and reads the team node. `{ inherited: true }` extends the finance lead's grant on the team node to the nodes under it ([`MemoryGrantInput`](../../memory/team-memory.md#memorygrantinput)). Neither agent can read the other's notes.

<!-- include: examples/cookbook/33-team-memory-with-review/index.mjs#L53-L63 -->
```js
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
```

### Open the review queue and the company store

`createMemoryPromotionQueue` holds proposals for company-wide rules. It merges proposals with the same content, and refuses a decision whose reviewer is not a person. The institutional store receives only approved rules, and `tenancy` stamps the `orgId` an `org` record needs to be recalled ([`WriteInstitutionalMemoryOptions`](../../memory/team-memory.md#writeinstitutionalmemoryoptions)). The recipe seeds one earlier rule, approved by a controller who has since left.

<!-- include: examples/cookbook/33-team-memory-with-review/index.mjs#L65-L76 -->
```js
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
```

### Let the agent propose, and nothing more

The agent's only tool proposes a rule for the whole company; `proposedScope: "org"` makes an approved rule an `org` record ([`MemoryPromotionCandidateInput`](../../memory/team-memory.md#memorypromotioncandidateinput)). Proposing is all an agent can do: the queue refuses a decision from an agent.

<!-- include: examples/cookbook/33-team-memory-with-review/index.mjs#L78-L90 -->
```js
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
```

### Show the agent only what it may read

`service.recall` over the team node returns the team's notes and the agent's own, not the audit bot's. `tokenBudget: 400` caps what it packs, dropping whole entries ([`MemoryRecallQuery`](../../memory/team-memory.md#memoryreadquery-and-memoryrecallquery)). The recipe puts the notes in the agent's instructions; `createModel()` returns its scripted model.

<!-- include: examples/cookbook/33-team-memory-with-review/index.mjs#L105-L120 -->
```js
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
```

### A person approves

`decide` returns the decided candidate with its new entry in the queue's hash-chained review log. `writeInstitutionalMemory` refuses anything not approved, and stamps the approver and the decision's `decisionReceiptId` on the stored record.

<!-- include: examples/cookbook/33-team-memory-with-review/index.mjs#L122-L127 -->
```js
// 4. A person decides. Approval returns a hash-chained receipt; writeInstitutionalMemory refuses
//    anything unapproved and stamps the approver and the receipt onto the stored record.
export async function approve({ queue, knowledge }, candidateId, reviewer = LEAD) {
  const result = queue.decide({ candidateId, verdict: "approve", reviewer, note: "Matches the new payment controls.", authenticatedCaller: { id: reviewer.id } });
  return writeInstitutionalMemory(knowledge, result, { tenancy: { orgId: "acme" }, queue });
}
```

### A person resolves the contradiction

`buildMemoryContradictionQueue` writes up each pair of rules that contradict each other, and `formatContradictionBrief` prints one for a person. The resolution is a typed link with the date the change took effect ([`ContradictionResolutionInput`](../../memory/team-memory.md#contradictionresolutioninput)): both rules stay stored, and `memoryRecordsAsOfResolutions` answers what held on a date.

<!-- include: examples/cookbook/33-team-memory-with-review/index.mjs#L129-L148 -->
```js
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
```
<!-- /steps -->

<details><summary>Source</summary>

The queue merges a proposal whose normalised content matches an existing candidate (`packages/memory/src/memory-promotion-queue.ts:234-253`), checks the reviewer before any state changes (`packages/memory/src/memory-promotion-queue.ts:281-284`), and accepts only a reviewer whose `kind` is `"human"` (`packages/memory/src/memory-review-authority.ts:111-118`). Contradictions are found pairwise within one scope (`packages/memory/src/memory-contradiction-review.ts:118-124`). Admin operations require a super-admin, and the set is empty unless `superAdminIds` fills it (`packages/memory/src/service/service.ts:156`, `packages/memory/src/service/service.ts:472-477`). A grant on an ancestor applies below it only when it is inherited (`packages/memory/src/service/acl.ts:142-154`). A proposal's scope defaults to `org`; the written record takes that scope and the `tenancy` ids, and a missing tenant id throws (`packages/memory/src/memory-promotion-queue.ts:265`, `packages/memory/src/memory-promotion-queue.ts:442-447`, `packages/memory/src/memory-promotion-queue.ts:467-479`). Recall packs whole entries under `tokenBudget` and drops the rest (`packages/memory/src/read/packer.ts:114-122`).

</details>

## Check that it works

<!-- verified-by: examples/cookbook/33-team-memory-with-review/index.test.mjs -->
```bash
node examples/cookbook/33-team-memory-with-review/index.mjs
```

```text title="Example output (yours will differ: timestamps and the contradiction id)"
ap-bot reads the audit bot's notes? false (no read grant for ap-bot)
agent: I proposed that vendor invoices above 50,000 USD need a second approver. It is waiting for a person to review it.
proposal mpq_0002: pending, proposed 2x
agent approval refused: memory_review_requires_human
approved by dana@acme (receipt mpq_0002#1): Vendor invoices above 50,000 USD need a second approver.
contradiction contra_fb0b3f7271486ed3 [org] basis=token-fingerprint overlap=0.8
Memory holds two incompatible statements about the same subject.
  OLDER (2026-09-26T04:14:42.565Z): Vendor invoices above 10,000 USD need a second approver.
  NEWER (2026-09-26T04:14:42.575Z): Vendor invoices above 50,000 USD need a second approver.
Did this CHANGE (the newer one supersedes the older from some date), or is one of them WRONG? The system cannot tell these apart from the text, and guessing would either destroy a fact or keep a false one.
  differs: older-only [10] | newer-only [50]
  older written by: UNATTRIBUTED
  newer written by: UNATTRIBUTED
  machineCanDecide: false
  options: newer_supersedes_older | older_stands_reject_newer | both_valid_different_context | both_wrong_reject_both | escalate
open contradictions after the resolution: 0
rules on 2026-06-15: [ 'Vendor invoices above 10,000 USD need a second approver.' ]
rules now: [ 'Vendor invoices above 50,000 USD need a second approver.' ]
review chain: {"ok":true,"checked":2}
```

The agent's proposal joins the audit bot's earlier one, so the candidate counts two proposals. An agent's approval is refused, and the lead's is stored. The new rule contradicts the old one, so a brief goes to a person, who dates the change 1 July: the old rule holds on 15 June, the new one from 1 July, including today. The recipe's test checks each of these, and that the grants survive a reopen.

## Limits

> [!WARNING]
> **Limits.**
> - The promotion queue lives in memory. Save `exportState()` (or call `saveMemoryPromotionQueueState`) and pass it back as `state`, or pending proposals and the review chain end with the process.
> - A reviewer counts as a person when its `kind` is `"human"` and its id is the `authenticatedCaller` you bind; a decision that binds none is refused. Authenticate reviewers in your app and pass that identity. See [known issues](../../help/known-issues.md#review-authority-is-only-as-good-as-the-identity-you-pass).
> - The contradiction queue skips a resolved pair only when you pass the store's links: `buildMemoryContradictionQueue(records, { links: await store.listLinks() })`.
> - Contradictions are found by word overlap, within one scope. A rule reworded with few shared words is not paired with the rule it replaces.
> - Search does not apply resolutions: it returns both rules. Read the rules in force with `memoryRecordsAsOfResolutions`.

<details><summary>Source</summary>

The queue is in-memory, and `exportState()` with the `state` option carries it across a restart (`packages/memory/src/memory-promotion-queue-state.ts`). The pairing uses a word-fingerprint overlap floor (`packages/memory/src/memory-contradiction-review.ts:96-97`) and skips superseded records and pairs joined by a resolution link (`packages/memory/src/memory-contradiction-review.ts:98-109`, `resolvedPairKeys` in the same file). The recipe's test finds both rules in a search after the resolution (`examples/cookbook/33-team-memory-with-review/index.test.mjs:159-160`).

</details>

## If something goes wrong

- `memory_review_requires_human` from `decide`: the reviewer's `kind` is not `"human"`. See [The promotion queue](../../memory/team-memory.md#the-promotion-queue).
- `MMS_ACCESS_DENIED` from `service.read`: the caller has no grant on that node. See [ACLs over the scope tree](../../memory/team-memory.md#acls-over-the-scope-tree).
- [Memory troubleshooting](../../help/troubleshooting/memory.md): errors from the stores.

## Related

<!-- cards -->
- [Cookbook 33: Team memory with review](../../../../examples/cookbook/33-team-memory-with-review/README.md): the recipe these steps come from.
- [Team memory](../../memory/team-memory.md): every option of the service, the queues and reconciliation.
- [Store only verified claims](store-only-verified-claims.md): a check, not a person, decides what is kept.
- [Expire stale facts](expire-stale-facts.md): as-of reads and facts that expire.
<!-- /cards -->
